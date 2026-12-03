// The enrichment engine. One tick() loads the tables, moves every open lead x field
// forward, and saves:
//
//   1. free sources      all of them, in parallel, once each (+ bounded retries)
//   2. validate phones   line type for every phone that does not have one
//   3. settle            close fields that are done or have nothing left to try
//   4. paid sources      one at a time, in order, batched across leads; the next
//                        provider only gets a lead when the previous one finished
//                        without a verified, personal value
//   5. free + validate + settle again (a paid result may have unlocked a free source)
//
// A source failing never closes a record: the record moves on to the next source,
// and only closes when every source is terminal, the time budget is spent, or a
// value good enough to stop is in hand.
import type { CircuitBreaker } from '../shared/breaker.ts';
import type { Config } from '../config.ts';
import { isJunkEmail, isLinkService } from '../shared/extract.ts';
import { normalizePhone } from '../shared/phone.ts';
import { decide, isProviderTrouble } from '../shared/retry.ts';
import { best, emailOwner, isDone, type CandidateRow } from './score.ts';
import type { AttemptRec, CandRec, FieldRec, FieldState, LeadRec, Status, Store, Tables } from '../storage/store.ts';
import type { Field, Found, FreeSource, Lead, PaidSource, PhoneValidator } from '../shared/types.ts';

export interface Engine {
  store: Store;
  cfg: Config;
  free: FreeSource[];
  paid: PaidSource[];      // order = waterfall order
  validator?: PhoneValidator;
  breaker: CircuitBreaker;
  now: () => Date;
  log?: (msg: string) => void;
}

const FIELDS: Field[] = ['email', 'phone'];
const TERMINAL: ReadonlySet<Status> = new Set(['ok', 'empty', 'failed', 'skipped']);

// ------------------------------------------------------------------ public API

export type NewLead = { linkedin_url: string } & Partial<Omit<Lead, 'id' | 'linkedin_url'>>;

export function normalizeUrl(url: string): string {
  return url.trim().split('?')[0].replace(/\/+$/, '');
}

/** Add a qualified lead and open both fields. Re-adding the same LinkedIn URL is a no-op. */
export function addLead(t: Tables, lead: NewLead, now: Date): number {
  const url = normalizeUrl(lead.linkedin_url);
  const existing = t.leads.find((l) => normalizeUrl(l.linkedin_url) === url);
  if (existing) return existing.id;
  const id = nextId(t.leads.map((l) => l.id));
  t.leads.push({
    id,
    linkedin_url: url,
    full_name: lead.full_name ?? null,
    first_name: lead.first_name ?? null,
    last_name: lead.last_name ?? null,
    company: lead.company ?? null,
    company_domain: lead.company_domain ?? null,
    website: lead.website ?? null,
    country: lead.country ?? null,
    score: lead.score ?? 0,
    about: lead.about ?? null,
    post_text: lead.post_text ?? null,
    post_url: lead.post_url ?? null,
    posted_at: lead.posted_at ?? null,
    last_post_url: lead.last_post_url ?? null,
    created_at: now.toISOString(),
  });
  openFields(t, id, now);
  return id;
}

export async function addLeads(store: Store, leads: NewLead[], now = new Date()): Promise<number[]> {
  const t = await store.load();
  const ids = leads.map((l) => addLead(t, l, now));
  await store.save(t);
  return ids;
}

export async function tick(e: Engine): Promise<{ open: number; closed: number }> {
  const t = await e.store.load();
  adoptPasted(e, t);
  backfillPosts(t);
  ensureAttempts(e, t);
  // Persist new attempt rows before any money is spent, so the checkpoints after a
  // paid call only ever update existing rows.
  await e.store.save(t);

  await runFree(e, t);
  learnDomains(t);
  await runValidation(e, t);
  let closed = settle(e, t);
  await runPaid(e, t);
  learnDomains(t);
  // Paid results can carry new inputs (a domain), so free sources get another look.
  await runFree(e, t);
  await runValidation(e, t);
  closed += settle(e, t);

  await e.store.save(t);
  return { open: t.fields.filter((f) => f.state === 'pending').length, closed };
}

/** When the next scheduled piece of work (retry, poll, validation) is due, or null if none is. */
export function nextDueAt(t: Tables): number | null {
  const open = new Set(t.fields.filter((f) => f.state === 'pending').map((f) => `${f.lead_id}|${f.field}`));
  const times = [
    ...t.attempts.filter((a) => (a.status === 'error' || a.status === 'submitted') && a.next_try_at).map((a) => ms(a.next_try_at)),
    ...t.candidates.filter((c) => c.field === 'phone' && c.line_type === null && c.next_validate_at && open.has(`${c.lead_id}|phone`)).map((c) => ms(c.next_validate_at)),
  ];
  return times.length ? Math.min(...times) : null;
}

/** "website(empty) · bettercontact(ok)" — what was tried, for the sheet. */
export function triedSummary(t: Tables, leadId: number, field: Field): string {
  return t.attempts
    .filter((a) => a.lead_id === leadId && a.field === field)
    .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.source.localeCompare(b.source))
    .map((a) => {
      const why = a.status === 'skipped' || a.status === 'failed' ? `:${(a.last_error ?? '').split(' ')[0]}` : '';
      const n = a.tries > 1 ? ` ×${a.tries}` : '';
      return `${a.source}(${a.status}${why}${n})`;
    })
    .join(' · ');
}

export interface CandidateIndex {
  byLead: Map<string, CandRec[]>;
  leadsPerValue: Map<string, Set<number>>;
}

/** Build once per pass: scanning every candidate per lead does not scale to a big sheet. */
export function indexCandidates(t: Tables): CandidateIndex {
  const byLead = new Map<string, CandRec[]>();
  const leadsPerValue = new Map<string, Set<number>>();
  for (const c of t.candidates) {
    const k = `${c.lead_id}|${c.field}`;
    byLead.set(k, [...(byLead.get(k) ?? []), c]);
    const v = `${c.field}|${c.norm}`;
    leadsPerValue.set(v, (leadsPerValue.get(v) ?? new Set()).add(c.lead_id));
  }
  return { byLead, leadsPerValue };
}

/** Candidate rows for one lead x field, in the scorer's shape. */
export function candidateRows(t: Tables, leadId: number, field: Field, idx = indexCandidates(t)): CandidateRow[] {
  return (idx.byLead.get(`${leadId}|${field}`) ?? []).map((c) => ({
    id: c.id, field: c.field, norm: c.norm, value: c.value, source: c.source, owner: c.owner,
    verified: c.verified, line_type: c.line_type, country: c.country,
    shared: idx.leadsPerValue.get(`${field}|${c.norm}`)?.size ?? 1,
  }));
}

// ------------------------------------------------------------------ setup

function nextId(ids: number[]): number {
  return ids.reduce((m, x) => (Number.isFinite(x) && x > m ? x : m), 0) + 1;
}

function openFields(t: Tables, leadId: number, now: Date, state: FieldState = 'pending', reason: string | null = null): void {
  for (const field of FIELDS) {
    if (t.fields.some((f) => f.lead_id === leadId && f.field === field)) continue;
    t.fields.push({
      lead_id: leadId, field, state, best_candidate_id: null, closed_reason: reason,
      opened_at: now.toISOString(), closed_at: state === 'pending' ? null : now.toISOString(),
    });
  }
}

/** Rows pasted straight into the sheet arrive without an id or fields. */
function adoptPasted(e: Engine, t: Tables): void {
  const now = e.now();
  const seen = new Map<string, number>();
  for (const l of t.leads) if (l.id > 0) seen.set(normalizeUrl(l.linkedin_url), l.id);
  for (const l of t.leads) {
    if (!l.linkedin_url) continue;
    if (!(l.id > 0)) {
      l.id = nextId(t.leads.map((x) => x.id));
      l.linkedin_url = normalizeUrl(l.linkedin_url);
      l.created_at ||= now.toISOString();
      l.score ??= 0;
      const dup = seen.get(l.linkedin_url);
      if (dup) {
        openFields(t, l.id, now, 'duplicate', `same LinkedIn URL as lead ${dup}`);
      } else {
        seen.set(l.linkedin_url, l.id);
        openFields(t, l.id, now);
      }
      e.log?.(`lead ${l.id} adopted from sheet: ${l.linkedin_url}`);
    } else if (!t.fields.some((f) => f.lead_id === l.id)) {
      openFields(t, l.id, now);
    }
  }
}

function ensureAttempts(e: Engine, t: Tables): void {
  const have = new Set(t.attempts.map((a) => key(a.lead_id, a.field, a.source)));
  const now = e.now().toISOString();
  for (const f of t.fields) {
    if (f.state !== 'pending') continue;
    for (const s of [...e.free, ...e.paid]) {
      if (!s.fields.includes(f.field) || have.has(key(f.lead_id, f.field, s.name))) continue;
      t.attempts.push({
        lead_id: f.lead_id, field: f.field, source: s.name, status: 'pending', tries: 0, polls: 0,
        next_try_at: null, external_id: null, input_key: null, cost_usd: 0, last_error: null, updated_at: now,
      });
    }
  }
}

/**
 * Leads made before posts were tracked on them have no post link. The Posts tab knows
 * which post each lead came from, so fill it in from there (newest first).
 */
function backfillPosts(t: Tables): void {
  for (const l of t.leads) {
    if (l.post_url) continue;
    const p = t.posts.filter((x) => x.lead_id === l.id && x.post_url).sort((a, b) => b.posted_at.localeCompare(a.posted_at))[0];
    if (!p) continue;
    l.post_url = p.post_url;
    l.posted_at ??= p.posted_at || null;
    l.post_text ??= p.text;
    l.last_post_url ??= p.post_url;
  }
}

// Mailbox providers and platforms: their domain says nothing about the lead's company.
const NOT_A_COMPANY = /^(gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|aol|proton|protonmail|gmx|zoho|mail|yandex|rediffmail|qq|163|linkedin)\./i;

/**
 * A company email found for free (in a post, on a profile) gives away the company's
 * domain. Without this the website crawl waits for input forever and the paid providers
 * search on a name alone (first live run: executivechef@rdhsgroup.com was found, and
 * rdhsgroup.com was never used).
 */
function learnDomains(t: Tables): void {
  for (const l of t.leads) {
    if (l.company_domain || l.website) continue;
    const c = t.candidates.find((x) => x.lead_id === l.id && x.field === 'email' && !NOT_A_COMPANY.test(x.norm.split('@')[1] ?? '') && !isLinkService(x.norm.split('@')[1] ?? ''));
    if (c) l.company_domain = c.norm.split('@')[1];
  }
}

// ------------------------------------------------------------------ helpers

const key = (leadId: number, field: string, source: string) => `${leadId}|${field}|${source}`;

function openList(t: Tables): { lead: LeadRec; field: FieldRec }[] {
  const leads = new Map(t.leads.map((l) => [l.id, l]));
  return t.fields
    .filter((f) => f.state === 'pending' && leads.has(f.lead_id))
    .map((f) => ({ lead: leads.get(f.lead_id)!, field: f }));
}

function attemptIndex(t: Tables): Map<string, AttemptRec> {
  return new Map(t.attempts.map((a) => [key(a.lead_id, a.field, a.source), a]));
}

function setAttempt(e: Engine, a: AttemptRec, patch: Partial<AttemptRec>): void {
  Object.assign(a, patch, { updated_at: e.now().toISOString() });
}

const ms = (iso: string | null) => (iso ? Date.parse(iso) : 0);
const later = (e: Engine, delayMs: number) => new Date(e.now().getTime() + delayMs).toISOString();

const ready = (a: AttemptRec | undefined, now: number) =>
  !!a && (a.status === 'pending' || a.status === 'no_input' || (a.status === 'error' && ms(a.next_try_at) <= now));

/** Record a failure: either schedule a bounded retry or give up on this source. */
function failAttempt(e: Engine, a: AttemptRec, err: unknown, triesAfter: number, counter: 'tries' | 'polls'): void {
  const d = decide(err, triesAfter, e.cfg);
  const msg = String((err as any)?.message ?? err).slice(0, 300);
  if (isProviderTrouble(err)) e.breaker.failure(a.source, e.now().getTime());
  if (d.retry) {
    setAttempt(e, a, { [counter]: triesAfter, status: counter === 'polls' ? 'submitted' : 'error', next_try_at: later(e, d.delayMs), last_error: msg });
  } else {
    setAttempt(e, a, { [counter]: triesAfter, status: 'failed', next_try_at: null, last_error: msg });
  }
  e.log?.(`${a.source} lead ${a.lead_id} ${a.field}: ${d.retry ? `retry in ${Math.round(d.delayMs / 1000)}s` : 'gave up'} — ${msg}`);
}

function pendingValidations(e: Engine, t: Tables, leadId: number): number {
  if (!e.validator) return 0;
  return t.candidates.filter((c) => c.lead_id === leadId && c.field === 'phone' && c.line_type === null && c.validate_tries < e.cfg.maxTries).length;
}

function paidActive(e: Engine, t: Tables, leadId: number): boolean {
  const names = new Set(e.paid.map((p) => p.name));
  return t.attempts.some((a) => a.lead_id === leadId && names.has(a.source) && (a.status === 'pending' || a.status === 'submitted' || a.status === 'error'));
}

// ------------------------------------------------------------------ candidates

function addCandidates(e: Engine, t: Tables, lead: Lead, source: string, found: Found[]): number {
  let n = 0;
  let maxId = t.candidates.reduce((m, c) => Math.max(m, c.id), 0);
  for (const f of found) {
    let norm: string;
    let country = f.country ?? null;
    let lineType = f.lineType ?? null;
    let libType: string | null = null;
    let owner = f.owner;
    let verified = f.verified ?? false;
    if (f.field === 'email') {
      norm = f.value.trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(norm) || isJunkEmail(norm)) continue;
      owner = emailOwner(norm, lead, f.owner);
    } else {
      const p = normalizePhone(f.value, f.country ?? lead.country);
      if (!p) continue; // invalid, or a bare number with no country to anchor it
      norm = p.e164;
      country ??= p.country;
      libType = p.libType;
      if (lineType === 'unknown') lineType = null; // let the validator have a go
      verified = lineType === 'mobile' && (f.verified ?? true);
    }
    if (t.candidates.some((c) => c.lead_id === lead.id && c.field === f.field && c.norm === norm && c.source === source)) continue;
    t.candidates.push({
      id: ++maxId, lead_id: lead.id, field: f.field, value: f.value, norm, source, owner,
      verified, status: f.status ?? null, line_type: lineType, lib_type: libType, country,
      validated_by: lineType ? source : null, validate_tries: 0, next_validate_at: null,
      note: f.note ?? null, created_at: e.now().toISOString(),
    });
    n++;
  }
  return n;
}

// ------------------------------------------------------------------ 1. free sources

async function runFree(e: Engine, t: Tables): Promise<void> {
  const atts = attemptIndex(t);
  const now = e.now().getTime();
  const byLead = new Map<number, { lead: LeadRec; fields: Field[] }>();
  for (const { lead, field } of openList(t)) {
    const g = byLead.get(lead.id) ?? { lead, fields: [] };
    g.fields.push(field.field);
    byLead.set(lead.id, g);
  }

  const jobs: (() => Promise<void>)[] = [];
  for (const { lead, fields: open } of byLead.values()) {
    for (const s of e.free) {
      const input = s.inputKey(lead);
      // A source that came back empty runs once more when its input changed: the website
      // crawl first tries a site guessed from the company name, and a paid provider may
      // later supply the real domain.
      const again = (a: AttemptRec) => a.status === 'empty' && input !== null && a.input_key !== null && a.input_key !== input;
      const mine = s.fields.filter((f) => open.includes(f)).map((f) => atts.get(key(lead.id, f, s.name))).filter((a): a is AttemptRec => ready(a, now) || (!!a && again(a)));
      if (mine.length === 0) continue;
      if (input === null) {
        for (const a of mine) if (a.status !== 'no_input') setAttempt(e, a, { status: 'no_input' });
        continue;
      }
      jobs.push(async () => {
        try {
          const found = await s.run(lead);
          addCandidates(e, t, lead, s.name, found);
          for (const a of mine) {
            const got = found.some((x) => x.field === a.field);
            setAttempt(e, a, { status: got ? 'ok' : 'empty', tries: a.tries + 1, input_key: input, next_try_at: null, last_error: null });
          }
        } catch (err) {
          for (const a of mine) failAttempt(e, a, err, a.tries + 1, 'tries');
        }
      });
    }
  }
  await pool(jobs, e.cfg.concurrency);
}

// ------------------------------------------------------------------ 2. phone validation

async function runValidation(e: Engine, t: Tables): Promise<void> {
  const now = e.now().getTime();
  const openPhone = new Set(t.fields.filter((f) => f.field === 'phone' && f.state === 'pending').map((f) => f.lead_id));
  const todo = t.candidates.filter((c) =>
    c.field === 'phone' && openPhone.has(c.lead_id) && c.line_type === null &&
    c.validate_tries < e.cfg.maxTries && ms(c.next_validate_at) <= now);

  for (const c of todo) {
    if (!e.validator) {
      // No Twilio key (local dev): fall back to libphonenumber's offline answer.
      Object.assign(c, { line_type: c.lib_type ?? 'unknown', verified: c.lib_type === 'mobile', validated_by: 'libphonenumber' });
      continue;
    }
    // Same number already measured for any lead: reuse it, do not pay twice.
    const prior = t.candidates.find((x) => x !== c && x.field === 'phone' && x.norm === c.norm && x.validated_by === e.validator!.name && x.line_type);
    if (prior) {
      Object.assign(c, { line_type: prior.line_type, verified: prior.line_type === 'mobile', validated_by: e.validator.name, country: c.country ?? prior.country });
      continue;
    }
    if (e.breaker.isOpen(e.validator.name, now)) continue;
    try {
      const r = await e.validator.validate(c.norm);
      e.breaker.success(e.validator.name);
      Object.assign(c, { line_type: r.lineType, verified: r.lineType === 'mobile', validated_by: e.validator.name, country: r.country ?? c.country, validate_tries: c.validate_tries + 1 });
      spend(e, t, c.lead_id, e.validator.name, e.validator.costUsd);
    } catch (err) {
      const tries = c.validate_tries + 1;
      const d = decide(err, tries, e.cfg);
      if (isProviderTrouble(err)) e.breaker.failure(e.validator.name, now);
      if (d.retry) {
        Object.assign(c, { validate_tries: tries, next_validate_at: later(e, d.delayMs) });
      } else {
        // Out of tries: keep the number, unverified, so the field is not stuck waiting.
        Object.assign(c, { validate_tries: tries, line_type: 'unknown', note: `validation failed: ${String((err as any)?.message ?? err).slice(0, 200)}` });
      }
    }
  }
}

// ------------------------------------------------------------------ 3. settle

function settle(e: Engine, t: Tables): number {
  const now = e.now().getTime();
  let closed = 0;
  const idx = indexCandidates(t);
  for (const { lead, field } of openList(t)) {
    const top = best(candidateRows(t, lead.id, field.field, idx), lead);
    const mine = t.attempts.filter((a) => a.lead_id === lead.id && a.field === field.field);

    if (top && isDone(top, e.cfg)) {
      close(e, field, 'found_verified', top.m.ids[0], 'verified', mine);
      closed++;
      continue;
    }
    if (mine.some((a) => a.status === 'submitted')) continue;
    if (field.field === 'phone' && pendingValidations(e, t, lead.id) > 0) continue;

    const outOfTime = now - ms(field.opened_at) >= e.cfg.leadTimeBudgetMs;
    // A source waiting for input (website needs a domain) may still get it from a paid
    // lookup running for this lead, on either field. Do not close under it.
    const waitingInput = mine.some((a) => a.status === 'no_input') && paidActive(e, t, lead.id);
    if (waitingInput && !outOfTime) continue;

    const allTried = mine.every((a) => TERMINAL.has(a.status) || a.status === 'no_input');
    if (allTried || outOfTime) {
      close(e, field, top ? 'found_partial' : 'exhausted', top?.m.ids[0] ?? null, allTried ? 'all_sources_tried' : 'time_budget', mine);
      closed++;
    }
  }
  return closed;
}

function close(e: Engine, f: FieldRec, state: FieldState, bestId: number | null, reason: string, mine: AttemptRec[]): void {
  Object.assign(f, { state, best_candidate_id: bestId, closed_reason: reason, closed_at: e.now().toISOString() });
  // Whatever never ran is marked skipped with the reason, so the audit trail is complete.
  for (const a of mine) {
    if (TERMINAL.has(a.status) || a.status === 'submitted') continue;
    const why = a.status === 'no_input' ? 'no_input' : reason === 'verified' ? 'done' : reason;
    setAttempt(e, a, { status: 'skipped', last_error: why });
  }
  e.log?.(`lead ${f.lead_id} ${f.field}: ${state} (${reason})`);
}

// ------------------------------------------------------------------ 4. paid sources

async function runPaid(e: Engine, t: Tables): Promise<void> {
  await pollPaid(e, t);
  await submitPaid(e, t);
}

async function pollPaid(e: Engine, t: Tables): Promise<void> {
  const now = e.now().getTime();
  const batches = new Map<string, AttemptRec[]>();
  for (const a of t.attempts) {
    if (a.status !== 'submitted' || ms(a.next_try_at) > now || !a.external_id) continue;
    const k = `${a.source}|${a.external_id}`;
    batches.set(k, [...(batches.get(k) ?? []), a]);
  }
  const leads = new Map(t.leads.map((l) => [l.id, l]));

  for (const group of batches.values()) {
    const { source, external_id } = group[0];
    const s = e.paid.find((p) => p.name === source);
    if (!s || e.breaker.isOpen(source, now)) continue;
    let result: Awaited<ReturnType<PaidSource['poll']>>;
    try {
      result = await s.poll(external_id!);
      e.breaker.success(source);
    } catch (err) {
      for (const a of group) failAttempt(e, a, err, a.polls + 1, 'polls');
      continue;
    }

    if (result === null) {
      for (const a of group) {
        const polls = a.polls + 1;
        if (polls >= e.cfg.pollScheduleMs.length) setAttempt(e, a, { polls, status: 'failed', next_try_at: null, last_error: 'poll_timeout' });
        else setAttempt(e, a, { polls, next_try_at: later(e, e.cfg.pollScheduleMs[polls]) });
      }
      continue;
    }

    const charged = new Set<number>();
    for (const a of group) {
      const r = result.get(a.lead_id);
      const lead = leads.get(a.lead_id);
      let cost = 0;
      if (r && lead) {
        if (r.updates?.company_domain) lead.company_domain ??= r.updates.company_domain;
        if (r.updates?.website) lead.website ??= r.updates.website;
        // Results for every requested field are stored, even if the field closed meanwhile.
        addCandidates(e, t, lead, source, r.found.filter((f) => f.field === a.field));
        if (!charged.has(a.lead_id)) {
          cost = r.costUsd;
          charged.add(a.lead_id);
          if (cost > 0) spend(e, t, a.lead_id, source, cost);
        }
      }
      const got = !!r?.found.some((f) => f.field === a.field);
      setAttempt(e, a, { status: got ? 'ok' : 'empty', polls: a.polls + 1, next_try_at: null, cost_usd: cost, last_error: null });
    }
    await e.store.save(t); // checkpoint: results that cost money are never lost
  }
}

async function submitPaid(e: Engine, t: Tables): Promise<void> {
  const atts = attemptIndex(t);
  const now = e.now().getTime();

  // For each open field, which paid source's turn is it?
  const want = new Map<string, Map<number, { lead: LeadRec; fields: Field[]; atts: AttemptRec[] }>>();
  for (const { lead, field: fr } of openList(t)) {
    const field = fr.field;
    const freeStillPending = e.free.some((s) => s.fields.includes(field) && atts.get(key(lead.id, field, s.name))?.status === 'pending');
    if (freeStillPending) continue;                                 // free first
    if (field === 'phone' && pendingValidations(e, t, lead.id) > 0) continue;

    for (const s of e.paid) {
      if (!s.fields.includes(field)) continue;
      const a = atts.get(key(lead.id, field, s.name));
      if (!a || TERMINAL.has(a.status)) continue;                  // this one is finished: next
      if (a.status === 'submitted') break;                         // its turn, already running
      if (a.status === 'error' && ms(a.next_try_at) > now) break;  // its turn, waiting to retry
      if (!s.canTake(lead)) {
        if (a.status !== 'no_input') setAttempt(e, a, { status: 'no_input' });
        continue;                                                  // cannot take this lead: next
      }
      if (e.breaker.isOpen(s.name, now)) continue;                 // provider paused: next one meanwhile
      if (!paidTierOk(e, t, lead.id)) {
        setAttempt(e, a, { status: 'skipped', last_error: 'tier' });
        continue;
      }
      if (field === 'phone' && e.cfg.phonePolicy === 'high_score' && lead.score < e.cfg.highScore) {
        setAttempt(e, a, { status: 'skipped', last_error: 'phone_policy' });
        continue;
      }
      const bySource = want.get(s.name) ?? new Map();
      const item = bySource.get(lead.id) ?? { lead, fields: [], atts: [] };
      item.fields.push(field);
      item.atts.push(a);
      bySource.set(lead.id, item);
      want.set(s.name, bySource);
      break;
    }
  }

  let dayLeft = e.cfg.dailySpendCapUsd - spentSince(t, startOfDay(e.now()));
  for (const [name, items] of want) {
    const s = e.paid.find((p) => p.name === name)!;
    const accepted: { lead: LeadRec; fields: Field[]; atts: AttemptRec[] }[] = [];
    for (const item of items.values()) {
      const est = s.estimateUsd(item.fields);
      const leadLeft = e.cfg.leadSpendCapUsd - spentOnLead(t, item.lead.id);
      if (est > leadLeft) {
        for (const a of item.atts) setAttempt(e, a, { status: 'skipped', last_error: 'lead_spend_cap' });
        continue;
      }
      if (est > dayLeft) continue;                                 // wait for tomorrow's budget
      dayLeft -= est;
      accepted.push(item);
    }

    // Batch only leads asking for the same fields: request flags are per batch.
    const byFields = new Map<string, typeof accepted>();
    for (const it of accepted) {
      const k = [...it.fields].sort().join(',');
      byFields.set(k, [...(byFields.get(k) ?? []), it]);
    }
    for (const group of byFields.values()) {
      for (let i = 0; i < group.length; i += s.maxBatch) {
        const chunk = group.slice(i, i + s.maxBatch);
        const allAtts = chunk.flatMap((c) => c.atts);
        try {
          const id = await s.submit(chunk.map((c) => ({ lead: c.lead, fields: [...c.fields].sort() as Field[] })));
          e.breaker.success(name);
          for (const a of allAtts) {
            setAttempt(e, a, { status: 'submitted', external_id: id, tries: a.tries + 1, polls: 0, next_try_at: later(e, e.cfg.pollScheduleMs[0]), last_error: null });
          }
          e.log?.(`${name}: submitted ${chunk.length} leads as ${id}`);
        } catch (err) {
          for (const a of allAtts) failAttempt(e, a, err, a.tries + 1, 'tries');
        }
        await e.store.save(t); // checkpoint: a crash now must not resubmit (and re-bill) this batch
      }
    }
  }
}

// ------------------------------------------------------------------ money

const TIER_RANK: Record<string, number> = { hot: 3, strong: 2, review: 1, low: 0 };

/**
 * Paid lookups only for the leads worth the money: the best tier of the lead's posts must be
 * in ENRICH_PAID_TIERS (default hot, strong). A lead with no judged post (pasted in by hand)
 * was chosen by a person and is always allowed.
 */
function paidTierOk(e: Engine, t: Tables, leadId: number): boolean {
  const tiers = t.posts.filter((p) => p.lead_id === leadId && p.tier).map((p) => p.tier!);
  if (tiers.length === 0) return true;
  const top = tiers.sort((a, b) => (TIER_RANK[b] ?? 0) - (TIER_RANK[a] ?? 0))[0];
  return e.cfg.enrichPaidTiers.includes(top);
}

function spend(e: Engine, t: Tables, leadId: number, source: string, usd: number): void {
  t.spend.push({ at: e.now().toISOString(), lead_id: leadId, source, usd });
}

function spentOnLead(t: Tables, leadId: number): number {
  return t.spend.filter((s) => s.lead_id === leadId).reduce((sum, s) => sum + s.usd, 0);
}

function spentSince(t: Tables, since: Date): number {
  const from = since.getTime();
  return t.spend.filter((s) => ms(s.at) >= from).reduce((sum, s) => sum + s.usd, 0);
}

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x;
}

async function pool(jobs: (() => Promise<void>)[], n: number): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => {
    while (i < jobs.length) await jobs[i++]();
  }));
}

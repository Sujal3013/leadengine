// Mirror of the Excel workbooks into one Google Sheet, through an Apps Script web app
// bound to that sheet (src/sheet/sheet-webapp.gs). The Excel files stay the engine's own
// store; the Google Sheet is where people read and share the results.
//
//   Leads      every lead from every search: "Added On", "Search" + the business columns,
//              and "Status" for the team to fill (Contacted / Replied / Meeting / Client)
//   Agency Partnership   the same, for agencies asking for a media buyer for their clients
//   Posts      every post judged, with its verdict and reason
//   Jobs - Freelance & Contract / Jobs - Filtered Out   LinkedIn job leads and the jobs the rules dropped
//   Sync Log   one line per sync: which rows are new
//
// New rows are appended at the bottom and highlighted; known rows are updated in place.
// Only rows that are new or changed since the last sync are sent (SentLog): sending every post
// on every sync stopped working at ~2,900 rows (12 Dec 2026: the web app answered with an HTML
// error page twice), and the server runs twice a day.
// The rows are built once (workbookRows, jobRows) and go to the Google Sheet and to its local
// copy, output/google-sheet-copy.xlsx (src/sheet/copy.ts), the same way.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { indexCandidates } from '../enrichment/engine.ts';
import { JOB_WHY, type Judged, type JobsState } from '../jobs/rules.ts';
import { HIRING_PRIORITY, LEADS_VIEW, leadView } from '../storage/layout.ts';
import type { Tables } from '../storage/store.ts';

export interface SheetConfig { url: string; secret: string; fetchImpl?: typeof fetch }

const LEAD_KEY = 'Lead Key';
export const LEAD_HEADERS = ['Added On', 'Search', 'Status', ...LEADS_VIEW.map((c) => c.h), LEAD_KEY];
export const AGENCY_TAB = 'Agency Partnership';
export const JOB_BOARD_TAB = 'Job Board Leads';
/** Companies hiring in-house for the work (HIRING_LEADS=secondary, 14 Dec 2026). */
export const HIRING_TAB = 'Hiring Leads (in-house)';
/** Why a post is or is not a lead, in plain words, for the person checking the filter. */
export const DROPPED_BECAUSE: Record<string, string> = {
  keep: 'LEAD (kept)', repeat_author: 'Same person: their newer post is the lead',
  excluded_location: 'Excluded country (exclude_locations; India too since 17 Dec 2026, the team finds Indian leads by hand)', wrong_location: 'Outside the target location', weak_location: 'Location unsure', unknown_location: 'Location unknown',
  off_topic: 'Not about ads services', self_promo: 'Seller promoting own services', pre_seller: 'Seller promoting own services',
  pre_training: 'Course / training', pre_job: 'Job seeker or CV request', job_board: 'JOB BOARD LEAD (secondary: recruiter / jobs page)', hiring_off: 'Full-time in-house hiring',
  no_jobs_country: 'Job posting from India (only freelance / agency work is taken from there)',
  over_share: 'GOOD LEAD from India, over its share of this run (HOME_MAX_SHARE): waits for the next run while it is fresh',
  same_ask: 'Same request as another lead (posted twice, e.g. by the person and the company page)',
  hiring_lead: 'HIRING LEAD (secondary: their own company hires in-house; pitch a freelancer / agency instead)',
  restricted_business: 'Gambling or illegal business (never taken)',
  permanent_job: 'A job (employee hiring), not freelance / project / agency work',
  local_only: 'Wants a provider in their own place (local / based there / on-site)', language_required: 'Needs a language other than English or Hindi',
  too_old: 'Too old (outside the lead time window, LEAD_MAX_AGE_DAYS)', tips_post: 'Tips / opinion post (nobody is asking)', mnc_salaried: 'Big company hiring an employee (salaried / fixed-term)',
  not_buyer: 'Not asking for outside help', low_score: 'Weak buying signal', agency_off: 'Agency partnership (switched off)', pain_off: 'Problem only (switched off)',
  not_english: 'Not English', empty: 'No text', unclassified: 'AI could not judge',
  other_platform: 'Other ad platform only (not Meta)', needs_profile: 'Waiting for author profile (next run)',
  needs_ai: 'Waiting for the AI: Claude was unavailable (judged on the next run, no new Apify cost)',
};
export const POST_HEADERS = [
  'Fetched At', 'Search', 'Status', 'Dropped Because', 'Posted At', 'Post URL', 'Author Name', 'Author URL', 'Author Type', 'Country',
  'Verdict', 'Tier', 'Intent Points', 'Lead Type', 'Signals', 'Signal', 'Relevance', 'Buyer Score', 'Author Role', 'Looking For', 'Need', 'Reason', 'Post Text', 'Query',
];
const LOG_HEADERS = ['Synced At', 'Search', 'New Leads', 'New Lead Rows', 'Updated Leads', 'New Posts', 'New Post Rows', 'Total Leads In Sheet'];
export const JOBS_TAB = 'Jobs - Freelance & Contract';
export const JOBS_FILTERED_TAB = 'Jobs - Filtered Out';
export const JOB_KEY = 'Job Key';
/** Columns a sync never overwrites once set: the first-seen time and the team's Status. */
export const LEAD_KEEP = ['Added On', 'Search', 'Status'];
export const POST_KEEP = ['Fetched At', 'Search', 'Status'];
export const JOB_KEEP = ['Added On', 'Status'];
/** What the Sheet has already accepted (SentLog), next to the workbooks. */
export const SENT_FILE = 'sheet-sent.json';

type Row = Record<string, unknown>;

const MAX_TEXT = 2000; // posts are long; the full text stays in the Excel file
const POSTS_PER_REQUEST = 250;

export interface SyncResult { newLeads: number; leadRows: string; updatedLeads: number; newPosts: number; postRows: string; totalLeads: number; tabs: Record<string, { added: number; rows: string }> }

/** IST, as Harish reads it: "2026-11-02 10:30". */
export const stamp = (d: Date) => d.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16);

/** "looking for a marketing agency | Dubai, UAE, Abu Dhabi" from the workbook's Inputs tab. */
export function searchLabel(inputs: [string, string][], fallback: string): string {
  const get = (k: string) => inputs.find(([label]) => label === k)?.[1] ?? '';
  const first = get('Keywords').split(',')[0].trim();
  const where = get('Locations').trim();
  return [first, where].filter(Boolean).join(' | ') || fallback;
}

async function call(cfg: SheetConfig, body: object): Promise<any> {
  const f = cfg.fetchImpl ?? fetch;
  let last = '';
  // Apps Script sometimes answers a good request with an HTML page or a cut-off body, and
  // serves the previous deployment for a few seconds after a redeploy: retry.
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await f(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, secret: cfg.secret }),
        redirect: 'follow',
        signal: AbortSignal.timeout(120_000),
      });
      const text = await res.text();
      let json: any;
      try { json = JSON.parse(text); } catch { last = `not JSON (${res.status}): ${text.slice(0, 120)}`; }
      if (json?.ok) return json;
      if (json) last = String(json.error ?? JSON.stringify(json)).slice(0, 300);
      if (/bad secret/.test(last)) break; // retrying cannot fix a wrong secret
    } catch (e: any) {
      last = String(e?.message ?? e);
    }
    if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 3000));
  }
  if (/bad secret/.test(last)) throw new Error('Google Sheet refused the secret: the script in the sheet must be the one from "node src/cli.ts sheet-setup", deployed again (Deploy -> Manage deployments -> Edit -> New version)');
  throw new Error(`Google Sheet sync failed: ${last}`);
}

const range = (a: number, b: number) => (a ? (a === b ? `${a}` : `${a}-${b}`) : '');

/**
 * What each tab last received, per row key, as a short hash (output/sheet-sent.json), so a sync
 * sends only new and changed rows. Columns in `ignore` (the keepIfSet ones: "Added On", "Fetched
 * At", "Status") do not count as a change. A row deleted in the Sheet by hand is not sent again:
 * `sync --full` sends everything once more. Without a file (tests, null) nothing is remembered.
 */
export class SentLog {
  private readonly file: string | null;
  private readonly seen: Record<string, string>;
  private dirty = false;

  constructor(file: string | null, seen: Record<string, string> = {}) {
    this.file = file;
    this.seen = seen;
  }

  static async load(file: string, full = false): Promise<SentLog> {
    const seen = full ? {} : await readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
    return new SentLog(file, seen);
  }

  private static hash(row: Record<string, unknown>, ignore: string[]): string {
    const kept = Object.entries(row).filter(([k]) => !ignore.includes(k)).sort(([a], [b]) => a.localeCompare(b));
    // A lead's age changes every day; after a week it no longer matters, so old rows stop being resent.
    const norm = kept.map(([k, v]) => [k, k === 'Post Age (days)' && Number(v) > 7 ? 'old' : v]);
    return createHash('sha256').update(JSON.stringify(norm)).digest('hex').slice(0, 16);
  }

  /** A one-time step already done (stored next to the rows, under a name no tab uses). */
  has(flag: string): boolean { return `#${flag}` in this.seen; }
  async flag(flag: string): Promise<void> {
    this.seen[`#${flag}`] = new Date().toISOString();
    if (this.file) await writeFile(this.file, JSON.stringify(this.seen));
  }

  changed(tab: string, key: string, rows: Record<string, unknown>[], ignore: string[]): Record<string, unknown>[] {
    return rows.filter((r) => this.seen[`${tab}|${r[key]}`] !== SentLog.hash(r, ignore));
  }

  /** After the sheet accepted `rows`; saved at once, so a sync stopped halfway resumes where it was. */
  async mark(tab: string, key: string, rows: Record<string, unknown>[], ignore: string[]): Promise<void> {
    for (const r of rows) this.seen[`${tab}|${r[key]}`] = SentLog.hash(r, ignore);
    this.dirty ||= rows.length > 0;
    if (this.file && this.dirty) {
      await writeFile(this.file, JSON.stringify(this.seen));
      this.dirty = false;
    }
  }
}

/** Upsert rows into any tab, keyed by one column. Returns the new rows' range ("12-18"). */
export async function upsertTab(cfg: SheetConfig, sheet: string, key: string, headers: string[], rows: Record<string, unknown>[], keepIfSet: string[] = [], clearHighlight = true): Promise<{ added: number; updated: number; rows: string; total: number }> {
  // Only the columns in `headers` are written; a person's other columns and Status stay.
  const r = await call(cfg, { action: 'upsert', sheet, key, headers, rows, keepIfSet, clearHighlight });
  return { added: r.added, updated: r.updated ?? 0, rows: range(r.firstNewRow, r.lastNewRow), total: r.totalRows };
}

/** An ISO time as IST "2026-11-02 10:30"; '' when it is not a time. */
const ist = (iso: unknown) => {
  const d = new Date(String(iso ?? ''));
  return iso && !Number.isNaN(d.getTime()) ? stamp(d) : '';
};

export interface WorkbookRows { leads: Row[]; agency: Row[]; jobBoard: Row[]; hiring: Row[]; posts: Row[] }

/**
 * One workbook's rows for the Sheet's tabs. "Added On" is when the row reaches the Google Sheet
 * (`addedOn: 'sync'`, the Sheet's meaning since 2 Nov) or when the lead was found (`'found'`, for
 * the local copy: built from all the history at once, "now" would date every old lead today).
 */
export function workbookRows(t: Tables, search: string, now: Date, addedOn: 'sync' | 'found' = 'sync'): WorkbookRows {
  const idx = indexCandidates(t);
  const dup = new Set(t.fields.filter((f) => f.state === 'duplicate').map((f) => f.lead_id));
  // Oldest first, so the newest lead lands lowest in the sheet.
  const all = t.leads
    .filter((l) => !dup.has(l.id))
    .sort((a, b) => String(a.posted_at ?? '').localeCompare(String(b.posted_at ?? '')) || a.id - b.id)
    .map((l) => {
      const v = leadView(l, t, idx, now);
      const row: Row = { 'Added On': (addedOn === 'found' && ist(l.created_at)) || stamp(now), Search: search, Status: '' };
      for (const c of LEADS_VIEW) row[c.h] = v[c.k] ?? '';
      row[LEAD_KEY] = l.post_url || l.linkedin_url;
      return row;
    });
  // Job boards are secondary leads (owner, 3 Dec 2026): their own tab, after the buyers'.
  // In-house hires (HIRING_LEADS=secondary) get theirs too, after both.
  const jobBoard = all.filter((r) => r.Priority === '2 - Job board');
  const hiring = all.filter((r) => r.Priority === HIRING_PRIORITY);
  const buyers = all.filter((r) => r.Priority !== '2 - Job board' && r.Priority !== HIRING_PRIORITY);
  const agency = buyers.filter((r) => r['Lead Type'] === 'agency_partnership');
  const leads = buyers.filter((r) => r['Lead Type'] !== 'agency_partnership');
  const posts = [...t.posts]
    .sort((a, b) => String(a.posted_at ?? '').localeCompare(String(b.posted_at ?? '')))
    .map((p) => ({
      // IST like every other time in the Sheet (it was the UTC clock until 13 Dec 2026; rows sent
      // before keep their old value, "Fetched At" is never overwritten).
      'Fetched At': ist(p.fetched_at), Search: search, 'Posted At': String(p.posted_at ?? '').slice(0, 10),
      'Post URL': p.post_url, 'Author Name': p.author_name, 'Author URL': p.author_url, 'Author Type': p.author_type,
      Status: '', 'Dropped Because': DROPPED_BECAUSE[p.verdict] ?? p.verdict, Country: p.country ?? '', Verdict: p.verdict, Tier: p.tier ?? '', 'Intent Points': p.intent_points || '', 'Lead Type': p.lead_type ?? '', Signals: p.signals ?? '', Signal: p.signal ?? '', Relevance: p.relevance_score, 'Buyer Score': p.buyer_score,
      'Author Role': p.author_role ?? '', 'Looking For': p.provider_sought ?? '', Need: p.need ?? '', Reason: p.reason ?? '',
      'Post Text': String(p.text ?? '').slice(0, MAX_TEXT), Query: p.query,
    }));
  return { leads, agency, jobBoard, hiring, posts };
}

/** A dropped job, in plain words, so a person can check the filter and pick any worth a DM after all. */
function filteredJobRow(x: Judged): Row {
  const j = x.raw ?? {};
  const [type, engagement, role, cc] = x.reason.split(' · ');
  return {
    'Added On': ist(x.at), Status: '', 'Dropped Because': JOB_WHY[x.verdict] ?? x.verdict,
    'AI Read': `${type ?? ''} · ${engagement ?? ''} · ${String(role ?? '').replace('role:', '')}`,
    'Job Title': j.title ?? '', Company: j.companyName ?? '', Country: cc && cc !== '?' ? cc : '', Location: j.location ?? '',
    'Posted At': String(j.postedAt ?? '').slice(0, 10), 'Who To DM': j.jobPosterName ?? '', 'Poster Profile': j.jobPosterProfileUrl ?? '',
    'Company LinkedIn': String(j.companyLinkedinUrl ?? '').split('?')[0], 'Job Link': String(j.link ?? '').split('?')[0], [JOB_KEY]: x.id,
  };
}

/** Every job lead (the row saved when it was judged) and every dropped job, oldest first. */
export function jobRows(state: JobsState): { keeps: Row[]; filtered: Row[] } {
  const jobs = Object.values(state.jobs).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    keeps: jobs.filter((x) => x.verdict === 'keep' && x.row).map((x) => x.row!),
    filtered: jobs.filter((x) => x.verdict !== 'keep' && x.verdict !== 'unjudged' && x.raw).map(filteredJobRow),
  };
}

/** The columns of a set of rows, in first-seen order (older job rows lack columns added later). */
export function headersOf(rows: Row[]): string[] {
  const out = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) out.add(k);
  return [...out];
}

/**
 * Job leads and dropped jobs to the Sheet: only rows the Sheet has not accepted yet (SentLog),
 * so jobs judged in a run whose Sheet call failed reach it on the next sync. `all` sends every row.
 */
export async function syncJobs(cfg: SheetConfig, state: JobsState, sent: SentLog, opts: { all?: boolean; now?: Date } = {}): Promise<{ keeps: number; filtered: number }> {
  const { keeps, filtered } = jobRows(state);
  // One-time start of job tracking (13 Dec 2026). Before it, each jobs run sent only its own jobs
  // and nothing was recorded, so the Mac's 4,470 stored jobs would all look unsent and ~4,000 old
  // rows would land in the Sheet at once. Jobs judged more than 24 h before the first tracked sync
  // count as handled by the old code (all of them are in the local copy). A fresh state (GitHub)
  // has only new jobs, so nothing is skipped there.
  if (!sent.has('jobs-baseline')) {
    const cutoff = (opts.now ?? new Date()).getTime() - 24 * 3_600_000;
    const old = new Set(Object.values(state.jobs).filter((x) => Date.parse(x.at) < cutoff).map((x) => x.id));
    const isOld = (r: Row) => old.has(String(r[JOB_KEY]));
    await sent.mark(JOBS_TAB, JOB_KEY, keeps.filter(isOld), JOB_KEEP);
    await sent.mark(JOBS_FILTERED_TAB, JOB_KEY, filtered.filter(isOld), JOB_KEEP);
    await sent.flag('jobs-baseline');
  }
  const send = async (tab: string, rows: Row[]) => {
    const todo = opts.all ? rows : sent.changed(tab, JOB_KEY, rows, JOB_KEEP);
    const headers = headersOf(rows);
    let added = 0;
    for (let i = 0; i < todo.length; i += POSTS_PER_REQUEST) {
      const chunk = todo.slice(i, i + POSTS_PER_REQUEST);
      // Later chunks belong to the same sync: they keep the first chunk's highlight.
      const r = await call(cfg, { action: 'upsert', sheet: tab, key: JOB_KEY, headers, rows: chunk, keepIfSet: JOB_KEEP, clearHighlight: i === 0 });
      await sent.mark(tab, JOB_KEY, chunk, JOB_KEEP);
      added += r.added;
    }
    return added;
  };
  return { keeps: await send(JOBS_TAB, keeps), filtered: await send(JOBS_FILTERED_TAB, filtered) };
}

/** Push one workbook's leads and posts to the Google Sheet. `first` = the first workbook of this sync: it clears the previous sync's highlight. */
export async function syncWorkbook(cfg: SheetConfig, t: Tables, search: string, opts: { first?: boolean; now?: Date; sent?: SentLog } = {}): Promise<SyncResult> {
  const now = opts.now ?? new Date();
  const first = opts.first ?? true;
  const sent = opts.sent ?? new SentLog(null);
  const added = stamp(now);
  const { leads, agency, jobBoard, hiring, posts } = workbookRows(t, search, now);
  // Status is the team's column: written empty once, never overwritten.
  const upsertLeads = async (sheet: string, all: Record<string, unknown>[], always: boolean) => {
    const rows = sent.changed(sheet, LEAD_KEY, all, LEAD_KEEP);
    // The Leads tab is always called on the first workbook: it clears the last sync's highlight
    // and says how many rows the tab has.
    if (!rows.length && !always) return null;
    const r = await call(cfg, { action: 'upsert', sheet, key: LEAD_KEY, headers: LEAD_HEADERS, rows, keepIfSet: LEAD_KEEP, clearHighlight: first });
    await sent.mark(sheet, LEAD_KEY, rows, LEAD_KEEP);
    return r;
  };
  const lr = await upsertLeads('Leads', leads, true);
  const tabs: SyncResult['tabs'] = {};
  for (const [tab, rows] of [[AGENCY_TAB, agency], [JOB_BOARD_TAB, jobBoard], [HIRING_TAB, hiring]] as const) {
    const r = rows.length ? await upsertLeads(tab, rows, false) : null;
    if (r?.added) tabs[tab] = { added: r.added, rows: range(r.firstNewRow, r.lastNewRow) };
  }

  const postRows = sent.changed('Posts', 'Post URL', posts, POST_KEEP);
  let newPosts = 0, firstPost = 0, lastPost = 0;
  for (let i = 0; i < postRows.length; i += POSTS_PER_REQUEST) {
    const chunk = postRows.slice(i, i + POSTS_PER_REQUEST);
    const r = await call(cfg, {
      action: 'upsert', sheet: 'Posts', key: 'Post URL', headers: POST_HEADERS, rows: chunk,
      keepIfSet: POST_KEEP,
      clearHighlight: first && i === 0, // later chunks and workbooks belong to the same sync
    });
    await sent.mark('Posts', 'Post URL', chunk, POST_KEEP);
    newPosts += r.added;
    if (r.added) { firstPost ||= r.firstNewRow; lastPost = r.lastNewRow; }
  }

  const result: SyncResult = {
    newLeads: lr.added, leadRows: range(lr.firstNewRow, lr.lastNewRow), updatedLeads: lr.updated,
    newPosts, postRows: range(firstPost, lastPost), totalLeads: lr.totalRows, tabs,
  };
  await call(cfg, {
    action: 'log', headers: LOG_HEADERS,
    values: [added, search, result.newLeads, result.leadRows || '—', result.updatedLeads, result.newPosts, result.postRows || '—', result.totalLeads],
  });
  return result;
}

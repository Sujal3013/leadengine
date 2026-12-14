// The workbook layout: which tabs exist, their headers, and how a record becomes
// a row and back. Columns are always matched by HEADER NAME, never by position.
//
// "Leads" is the business view: the 8 columns a person works from, newest post first,
// rebuilt on every save. Everything the engine needs to resume lives in "Lead Data".
import type { CandidateIndex } from '../enrichment/engine.ts';
import { valueList } from '../enrichment/report.ts';
import type { FieldRec, LeadRec, Tables } from './store.ts';
import type { Field } from '../shared/types.ts';

export type Kind = 's' | 'n' | 'b';
export interface Col { h: string; k: string; t: Kind; width?: number }
const c = (h: string, k: string, t: Kind = 's', width?: number): Col => ({ h, k, t, width });

const VIEW_MAX_VALUES = 3;

// Who the buyer wants: the two lead categories the business works from.
const LOOKING_FOR: Record<string, string> = { freelancer: 'Freelancer', agency: 'Agency', either: 'Either' };

/** The Leads tab, in the order the business asked for. */
export const LEADS_VIEW: Col[] = [
  c('LinkedIn Post Link', 'post_url', 's', 40),
  c('Content', 'content', 's', 70),
  c('Country', 'country', 's', 9),
  c('Email(s)', 'emails', 's', 36),
  c('Phone Number(s)', 'phones', 's', 30),
  c('Name', 'name', 's', 22),
  c('Company Name', 'company', 's', 24),
  c('Last LinkedIn Post Link', 'last_post_url', 's', 40),
  // Why this lead, from its qualifying post (intent.ts).
  c('Tier', 'tier', 's', 8),
  c('Looking For', 'looking_for', 's', 11),
  c('Lead Type', 'lead_type', 's', 16),
  c('Intent Points', 'intent_points', 'n', 8),
  c('Why', 'why', 's', 50),
  c('First DM', 'first_dm', 's', 50),
  // The owner's order (3 Dec 2026): buyers' own asks first, then recruiters' / job pages' posts;
  // and how fresh the post is, since a lead is worth a DM for about a week.
  c('Priority', 'priority', 's', 13),
  c('Post Age (days)', 'age_days', 'n', 9),
];

export const HIRING_PRIORITY = '3 - Hiring';

/** A lead found only through in-house hiring posts, never through a buyer's ask or a job board post. */
function hiringOnly(t: Tables, leadId: number): boolean {
  let hiring = false;
  for (const x of t.posts) {
    if (x.lead_id !== leadId) continue;
    if (x.verdict === 'keep' || x.verdict === 'job_board') return false;
    if (x.verdict === 'hiring_lead') hiring = true;
  }
  return hiring;
}

/** "1 - Buyer" or "2 - Job board", from who wrote the lead's post. Empty for a lead pasted by hand. */
export const priorityOf = (authorRole: string | null | undefined): string =>
  authorRole === 'job_board_or_recruiter' ? '2 - Job board' : authorRole ? '1 - Buyer' : '';

/** Whole days since the post, or null when the date is unknown. */
export const ageDays = (postedAt: string | null | undefined, now: Date): number | null =>
  postedAt && Number.isFinite(Date.parse(postedAt)) ? Math.max(0, Math.floor((now.getTime() - Date.parse(postedAt)) / 86_400_000)) : null;

/** Engine-owned lead records: input, qualification and enrichment state. */
export const LEAD_DATA_COLS: Col[] = [
  c('Lead ID', 'id', 'n', 8), c('LinkedIn URL', 'linkedin_url', 's', 40), c('Full Name', 'full_name', 's', 20),
  c('First Name', 'first_name'), c('Last Name', 'last_name'), c('Company', 'company', 's', 20),
  c('Company Domain', 'company_domain', 's', 20), c('Website', 'website', 's', 24), c('Country', 'country', 's', 8),
  c('Score', 'score', 'n', 8), c('About', 'about', 's', 40), c('Post Text', 'post_text', 's', 40),
  c('Post URL', 'post_url', 's', 40), c('Posted At', 'posted_at', 's', 22), c('Last Post URL', 'last_post_url', 's', 40),
  c('Added At', 'created_at', 's', 22),
  c('Email Status', 'email_state'), c('Email Closed Reason', 'email_reason', 's', 18),
  c('Email Opened At', 'email_opened', 's', 22), c('Email Closed At', 'email_closed', 's', 22), c('Email Best ID', 'email_best', 'n'),
  c('Phone Status', 'phone_state'), c('Phone Closed Reason', 'phone_reason', 's', 18),
  c('Phone Opened At', 'phone_opened', 's', 22), c('Phone Closed At', 'phone_closed', 's', 22), c('Phone Best ID', 'phone_best', 'n'),
];

export const ATTEMPT_COLS: Col[] = [
  c('Lead ID', 'lead_id', 'n', 8), c('Field', 'field', 's', 8), c('Source', 'source'), c('Status', 'status'),
  c('Tries', 'tries', 'n', 6), c('Polls', 'polls', 'n', 6), c('Next Try At', 'next_try_at', 's', 22), c('External ID', 'external_id', 's', 24),
  c('Input Key', 'input_key', 's', 24), c('Cost USD', 'cost_usd', 'n', 9), c('Last Error', 'last_error', 's', 40), c('Updated At', 'updated_at', 's', 22),
];

export const CANDIDATE_COLS: Col[] = [
  c('Candidate ID', 'id', 'n', 8), c('Lead ID', 'lead_id', 'n', 8), c('Field', 'field', 's', 8), c('Value', 'value', 's', 28),
  c('Normalized', 'norm', 's', 28), c('Source', 'source'), c('Owner', 'owner'), c('Verified', 'verified', 'b'),
  c('Provider Status', 'status'), c('Line Type', 'line_type'), c('Lib Type', 'lib_type'), c('Country', 'country', 's', 8),
  c('Validated By', 'validated_by'), c('Validate Tries', 'validate_tries', 'n'), c('Next Validate At', 'next_validate_at', 's', 22),
  c('Note', 'note', 's', 30), c('Created At', 'created_at', 's', 22),
];

export const SPEND_COLS: Col[] = [c('At', 'at', 's', 22), c('Lead ID', 'lead_id', 'n', 8), c('Source', 'source'), c('USD', 'usd', 'n', 9)];

// Every post discovery bought, kept or not, with the reason. Also stops the same post
// from being classified (and paid for in AI calls) twice.
export const POST_COLS: Col[] = [
  c('Post ID', 'post_id', 's', 20), c('Post URL', 'post_url', 's', 40), c('Posted At', 'posted_at', 's', 22),
  c('Query', 'query', 's', 30), c('Author Name', 'author_name', 's', 20), c('Author URL', 'author_url', 's', 40),
  c('Author Type', 'author_type', 's', 10), c('Headline', 'headline', 's', 30), c('Post Text', 'text', 's', 60),
  c('Verdict', 'verdict', 's', 16), c('Relevance', 'relevance_score', 'n', 9), c('Buyer Score', 'buyer_score', 'n', 8),
  c('Signal', 'signal', 's', 8), c('Author Role', 'author_role', 's', 16), c('Looking For', 'provider_sought', 's', 11), c('Matched Phrase', 'matched_phrase', 's', 24),
  c('Need', 'need', 's', 30), c('Engagement', 'engagement', 's', 12), c('Urgency', 'urgency', 's', 9), c('Company', 'company', 's', 20),
  c('Country', 'country', 's', 8), c('City', 'city', 's', 14), c('Location Confidence', 'location_confidence', 'n', 10),
  c('Location Evidence', 'location_evidence', 's', 40), c('Reason', 'reason', 's', 50), c('Lead ID', 'lead_id', 'n', 8),
  c('Fetched At', 'fetched_at', 's', 22),
  c('Intent Points', 'intent_points', 'n', 8), c('Tier', 'tier', 's', 8), c('Lead Type', 'lead_type', 's', 16),
  c('Signals', 'signals', 's', 40), c('Evidence', 'evidence', 's', 40), c('First DM', 'first_dm', 's', 50),
];

export const ENGINE_TABS = [
  { name: 'Lead Data', cols: LEAD_DATA_COLS },
  { name: 'Attempts', cols: ATTEMPT_COLS },
  { name: 'Candidates', cols: CANDIDATE_COLS },
  { name: 'Spend', cols: SPEND_COLS },
  { name: 'Posts', cols: POST_COLS },
] as const;
export type TabName = (typeof ENGINE_TABS)[number]['name'];

// ------------------------------------------------------------------ cell conversion

export function parse(v: unknown, t: Kind): unknown {
  if (v === undefined || v === null || v === '') return t === 'n' ? 0 : t === 'b' ? false : null;
  if (t === 'n') { const n = Number(v); return Number.isFinite(n) ? n : 0; }
  if (t === 'b') return v === true || String(v).toLowerCase() === 'true';
  return String(v);
}

// ------------------------------------------------------------------ record <-> row

/** The business row for one lead. */
export function leadView(l: LeadRec, t: Tables, idx: CandidateIndex, now = new Date()): Record<string, unknown> {
  const p = t.posts.find((x) => x.lead_id === l.id && x.post_url === l.post_url) ?? t.posts.find((x) => x.lead_id === l.id && ['keep', 'job_board', 'hiring_lead'].includes(x.verdict));
  return {
    post_url: l.post_url,
    content: l.post_text,
    country: l.country,
    // The best three of each: the full list stays in the Candidates tab.
    emails: valueList(t, l, 'email', idx, VIEW_MAX_VALUES),
    phones: valueList(t, l, 'phone', idx, VIEW_MAX_VALUES),
    name: l.full_name ?? ([l.first_name, l.last_name].filter(Boolean).join(' ') || null),
    company: l.company,
    last_post_url: l.last_post_url,
    tier: p?.tier ?? null,
    looking_for: LOOKING_FOR[p?.provider_sought ?? ''] ?? null,
    lead_type: p?.lead_type ?? null,
    intent_points: p?.intent_points || null,
    why: [p?.signals, p?.evidence].filter(Boolean).join(' — ') || null,
    first_dm: p?.first_dm ?? null,
    // An in-house hire (HIRING_LEADS=secondary) comes after buyers and job boards. Read from all
    // the lead's posts: a newer post that took over the lead is stored as repeat_author.
    priority: (hiringOnly(t, l.id) ? HIRING_PRIORITY : priorityOf(p?.author_role)) || null,
    age_days: ageDays(l.posted_at, now),
  };
}

/** The Lead Data row: the lead plus both of its fields' states. */
export function leadToVals(l: LeadRec, t: Tables): Record<string, unknown> {
  const f = (field: Field) => t.fields.find((x) => x.lead_id === l.id && x.field === field);
  const fe = f('email');
  const fp = f('phone');
  return {
    ...l,
    email_state: fe?.state ?? '', email_reason: fe?.closed_reason ?? '',
    email_opened: fe?.opened_at ?? '', email_closed: fe?.closed_at ?? '', email_best: fe?.best_candidate_id ?? '',
    phone_state: fp?.state ?? '', phone_reason: fp?.closed_reason ?? '',
    phone_opened: fp?.opened_at ?? '', phone_closed: fp?.closed_at ?? '', phone_best: fp?.best_candidate_id ?? '',
  };
}

export function valsToLead(o: Record<string, any>): { lead: LeadRec; fields: FieldRec[] } {
  const lead: LeadRec = {
    id: o.id, linkedin_url: o.linkedin_url ?? '', full_name: o.full_name, first_name: o.first_name,
    last_name: o.last_name, company: o.company, company_domain: o.company_domain, website: o.website,
    country: o.country ? String(o.country).trim().toUpperCase() : null, score: o.score, about: o.about,
    post_text: o.post_text, post_url: o.post_url, posted_at: o.posted_at, last_post_url: o.last_post_url,
    created_at: o.created_at ?? '',
  };
  const fields: FieldRec[] = [];
  for (const field of ['email', 'phone'] as const) {
    const state = o[`${field}_state`];
    if (!state || !(o.id > 0)) continue;
    fields.push({
      lead_id: o.id, field, state, best_candidate_id: o[`${field}_best`] > 0 ? o[`${field}_best`] : null,
      closed_reason: o[`${field}_reason`] ?? null, opened_at: o[`${field}_opened`] ?? '', closed_at: o[`${field}_closed`] ?? null,
    });
  }
  return { lead, fields };
}

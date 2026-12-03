// Mirror of the Excel workbooks into one Google Sheet, through an Apps Script web app
// bound to that sheet (src/sheet/sheet-webapp.gs). The Excel files stay the engine's own
// store; the Google Sheet is where people read and share the results.
//
//   Leads      every lead from every search: "Added On", "Search" + the business columns,
//              and "Status" for the team to fill (Contacted / Replied / Meeting / Client)
//   Agency Partnership   the same, for agencies asking for a media buyer for their clients
//   Posts      every post judged, with its verdict and reason
//   Sync Log   one line per sync: which rows are new
//
// New rows are appended at the bottom and highlighted; known rows are updated in place.
import { indexCandidates } from '../enrichment/engine.ts';
import { LEADS_VIEW, leadView } from '../storage/layout.ts';
import type { Tables } from '../storage/store.ts';

export interface SheetConfig { url: string; secret: string; fetchImpl?: typeof fetch }

const LEAD_KEY = 'Lead Key';
export const LEAD_HEADERS = ['Added On', 'Search', 'Status', ...LEADS_VIEW.map((c) => c.h), LEAD_KEY];
export const AGENCY_TAB = 'Agency Partnership';
export const JOB_BOARD_TAB = 'Job Board Leads';
/** Why a post is or is not a lead, in plain words, for the person checking the filter. */
export const DROPPED_BECAUSE: Record<string, string> = {
  keep: 'LEAD (kept)', repeat_author: 'Same person: their newer post is the lead',
  excluded_location: 'Excluded country (IN/PK/BD/LK)', wrong_location: 'Outside the target location', weak_location: 'Location unsure', unknown_location: 'Location unknown',
  off_topic: 'Not about ads services', self_promo: 'Seller promoting own services', pre_seller: 'Seller promoting own services',
  pre_training: 'Course / training', pre_job: 'Job seeker or CV request', job_board: 'JOB BOARD LEAD (secondary: recruiter / jobs page)', hiring_off: 'Full-time in-house hiring',
  restricted_business: 'Gambling or illegal business (never taken)',
  permanent_job: 'A job (employee hiring), not freelance / project / agency work',
  local_only: 'Wants a provider in their own place (local / based there / on-site)', language_required: 'Needs a language other than English or Hindi',
  too_old: 'Too old (outside the lead time window, LEAD_MAX_AGE_DAYS)', tips_post: 'Tips / opinion post (nobody is asking)', mnc_salaried: 'Big company hiring an employee (salaried / fixed-term)',
  not_buyer: 'Not asking for outside help', low_score: 'Weak buying signal', agency_off: 'Agency partnership (switched off)', pain_off: 'Problem only (switched off)',
  not_english: 'Not English', empty: 'No text', unclassified: 'AI could not judge',
  other_platform: 'Other ad platform only (not Meta)', needs_profile: 'Waiting for author profile (next run)',
};
export const POST_HEADERS = [
  'Fetched At', 'Search', 'Status', 'Dropped Because', 'Posted At', 'Post URL', 'Author Name', 'Author URL', 'Author Type', 'Country',
  'Verdict', 'Tier', 'Intent Points', 'Lead Type', 'Signals', 'Signal', 'Relevance', 'Buyer Score', 'Author Role', 'Looking For', 'Need', 'Reason', 'Post Text', 'Query',
];
const LOG_HEADERS = ['Synced At', 'Search', 'New Leads', 'New Lead Rows', 'Updated Leads', 'New Posts', 'New Post Rows', 'Total Leads In Sheet'];

const MAX_TEXT = 2000; // posts are long; the full text stays in the Excel file
const POSTS_PER_REQUEST = 250;

export interface SyncResult { newLeads: number; leadRows: string; updatedLeads: number; newPosts: number; postRows: string; totalLeads: number }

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

/** Upsert rows into any tab, keyed by one column. Returns the new rows' range ("12-18"). */
export async function upsertTab(cfg: SheetConfig, sheet: string, key: string, headers: string[], rows: Record<string, unknown>[], keepIfSet: string[] = []): Promise<{ added: number; rows: string; total: number }> {
  const r = await call(cfg, { action: 'upsert', sheet, key, headers, rows, keepIfSet, clearHighlight: true });
  return { added: r.added, rows: range(r.firstNewRow, r.lastNewRow), total: r.totalRows };
}

/** Push one workbook's leads and posts to the Google Sheet. `first` = the first workbook of this sync: it clears the previous sync's highlight. */
export async function syncWorkbook(cfg: SheetConfig, t: Tables, search: string, opts: { first?: boolean; now?: Date } = {}): Promise<SyncResult> {
  const now = opts.now ?? new Date();
  const first = opts.first ?? true;
  const idx = indexCandidates(t);
  const added = stamp(now);
  const dup = new Set(t.fields.filter((f) => f.state === 'duplicate').map((f) => f.lead_id));
  // Oldest first, so the newest lead lands lowest in the sheet.
  const leads = t.leads
    .filter((l) => !dup.has(l.id))
    .sort((a, b) => String(a.posted_at ?? '').localeCompare(String(b.posted_at ?? '')) || a.id - b.id)
    .map((l) => {
      const v = leadView(l, t, idx);
      const row: Record<string, unknown> = { 'Added On': added, Search: search, Status: '' };
      for (const c of LEADS_VIEW) row[c.h] = v[c.k] ?? '';
      row[LEAD_KEY] = l.post_url || l.linkedin_url;
      return row;
    });
  // Status is the team's column: written empty once, never overwritten.
  const upsertLeads = (sheet: string, rows: Record<string, unknown>[]) =>
    call(cfg, { action: 'upsert', sheet, key: LEAD_KEY, headers: LEAD_HEADERS, rows, keepIfSet: ['Added On', 'Search', 'Status'], clearHighlight: first });
  // Job boards are secondary leads (owner, 3 Dec 2026): their own tab, after the buyers'.
  const jobBoard = leads.filter((r) => r.Priority === '2 - Job board');
  const agency = leads.filter((r) => r.Priority !== '2 - Job board' && r['Lead Type'] === 'agency_partnership');
  const lr = await upsertLeads('Leads', leads.filter((r) => r.Priority !== '2 - Job board' && r['Lead Type'] !== 'agency_partnership'));
  if (agency.length) await upsertLeads(AGENCY_TAB, agency);
  if (jobBoard.length) await upsertLeads(JOB_BOARD_TAB, jobBoard);

  const posts = [...t.posts]
    .sort((a, b) => String(a.posted_at ?? '').localeCompare(String(b.posted_at ?? '')))
    .map((p) => ({
      'Fetched At': String(p.fetched_at ?? '').slice(0, 16).replace('T', ' '), Search: search, 'Posted At': String(p.posted_at ?? '').slice(0, 10),
      'Post URL': p.post_url, 'Author Name': p.author_name, 'Author URL': p.author_url, 'Author Type': p.author_type,
      Status: '', 'Dropped Because': DROPPED_BECAUSE[p.verdict] ?? p.verdict, Country: p.country ?? '', Verdict: p.verdict, Tier: p.tier ?? '', 'Intent Points': p.intent_points || '', 'Lead Type': p.lead_type ?? '', Signals: p.signals ?? '', Signal: p.signal ?? '', Relevance: p.relevance_score, 'Buyer Score': p.buyer_score,
      'Author Role': p.author_role ?? '', 'Looking For': p.provider_sought ?? '', Need: p.need ?? '', Reason: p.reason ?? '',
      'Post Text': String(p.text ?? '').slice(0, MAX_TEXT), Query: p.query,
    }));
  let newPosts = 0, firstPost = 0, lastPost = 0;
  for (let i = 0; i < posts.length; i += POSTS_PER_REQUEST) {
    const r = await call(cfg, {
      action: 'upsert', sheet: 'Posts', key: 'Post URL', headers: POST_HEADERS, rows: posts.slice(i, i + POSTS_PER_REQUEST),
      keepIfSet: ['Fetched At', 'Search', 'Status'],
      clearHighlight: first && i === 0, // later chunks and workbooks belong to the same sync
    });
    newPosts += r.added;
    if (r.added) { firstPost ||= r.firstNewRow; lastPost = r.lastNewRow; }
  }

  const result: SyncResult = {
    newLeads: lr.added, leadRows: range(lr.firstNewRow, lr.lastNewRow), updatedLeads: lr.updated,
    newPosts, postRows: range(firstPost, lastPost), totalLeads: lr.totalRows,
  };
  await call(cfg, {
    action: 'log', headers: LOG_HEADERS,
    values: [added, search, result.newLeads, result.leadRows || '—', result.updatedLeads, result.newPosts, result.postRows || '—', result.totalLeads],
  });
  return result;
}

// The leads, and only the leads, in a Postgres database (owner, 13 Dec 2026): one table, one row
// per lead with its contact details and links, written after every server run next to the Google
// Sheet. Posts, dropped posts and the sync log stay in the workbooks and the Sheet.
//
//   leads   one row per lead_key (the post URL, or the LinkedIn job id for job leads)
//
// The pipeline owns the columns listed in COLUMNS and only ever writes those: columns added to the
// table later by anyone else are never touched, and no row is ever deleted.
// Rows are sent only when their content changed (content_hash), so a run sends a handful of rows,
// not the whole table.
import { createHash } from 'node:crypto';
import type { CandidateIndex } from '../enrichment/engine.ts';
import { indexCandidates } from '../enrichment/engine.ts';
import type { JobsState } from '../jobs/rules.ts';
import { HIRING_PRIORITY, leadView } from '../storage/layout.ts';
import type { Tables } from '../storage/store.ts';

/** Column name -> Postgres type. Order is the table's column order; new ones go at the end. */
export const COLUMNS = {
  lead_key: 'text',
  source: 'text',          // post | job | manual
  category: 'text',        // buyer | agency_partnership | job_board | hiring (in-house hire, HIRING_LEADS=secondary) | job | manual
  priority: 'integer',     // 1 = a buyer's own ask, 2 = a job board / recruiter post (owner, 3 Dec 2026), 3 = an in-house hire (14 Dec)
  name: 'text',
  headline: 'text',
  company: 'text',
  country: 'text',         // ISO2
  profile_url: 'text',     // the person's LinkedIn profile (job leads: the poster's, when known)
  company_url: 'text',     // the company's LinkedIn page (job leads)
  post_url: 'text',        // the post that made the lead (job leads: the job link)
  last_post_url: 'text',
  emails: 'text',
  phones: 'text',
  looking_for: 'text',     // Freelancer | Agency | Either
  lead_type: 'text',
  job_title: 'text',
  tier: 'text',
  intent_points: 'integer',
  need: 'text',
  why: 'text',
  first_dm: 'text',
  post_text: 'text',
  posted_at: 'timestamptz',
  found_at: 'timestamptz',
  search: 'text',
  content_hash: 'text',
} as const;
export type LeadRow = { [K in keyof typeof COLUMNS]: (typeof COLUMNS)[K] extends 'integer' ? number | null : string | null } & { lead_key: string; content_hash: string };

const NAMES = Object.keys(COLUMNS) as (keyof typeof COLUMNS)[];
const str = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v));
const int = (v: unknown): number | null => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null);
const iso = (v: unknown): string | null => (v && Number.isFinite(Date.parse(String(v))) ? new Date(String(v)).toISOString() : null);

/** Everything except the hash itself, so the same content always hashes the same. */
function withHash(r: Omit<LeadRow, 'content_hash'>): LeadRow {
  const content_hash = createHash('sha256').update(JSON.stringify(NAMES.filter((n) => n !== 'content_hash').map((n) => (r as any)[n] ?? null))).digest('hex').slice(0, 16);
  return { ...r, content_hash };
}

/** The leads of one workbook (posts found on LinkedIn, and leads pasted into the input). */
export function postLeadRows(t: Tables, search: string, idx: CandidateIndex = indexCandidates(t)): LeadRow[] {
  const dup = new Set(t.fields.filter((f) => f.state === 'duplicate').map((f) => f.lead_id));
  return t.leads.filter((l) => !dup.has(l.id)).map((l) => {
    const v = leadView(l, t, idx);
    const p = t.posts.find((x) => x.lead_id === l.id && x.post_url === l.post_url) ?? t.posts.find((x) => x.lead_id === l.id && x.verdict === 'keep');
    const source = p ? 'post' : 'manual';
    const category = !p ? 'manual' : v.priority === '2 - Job board' ? 'job_board' : v.priority === HIRING_PRIORITY ? 'hiring' : v.lead_type === 'agency_partnership' ? 'agency_partnership' : 'buyer';
    return withHash({
      lead_key: l.post_url || l.linkedin_url, source, category,
      priority: v.priority === '2 - Job board' ? 2 : v.priority === HIRING_PRIORITY ? 3 : v.priority ? 1 : null,
      name: str(v.name), headline: str(p?.headline), company: str(v.company), country: str(v.country),
      profile_url: str(l.linkedin_url), company_url: null, post_url: str(l.post_url), last_post_url: str(l.last_post_url),
      emails: str(v.emails), phones: str(v.phones), looking_for: str(v.looking_for), lead_type: str(v.lead_type), job_title: null,
      tier: str(v.tier), intent_points: int(v.intent_points), need: str(p?.need), why: str(v.why), first_dm: str(v.first_dm),
      post_text: str(l.post_text), posted_at: iso(l.posted_at), found_at: iso(l.created_at), search: str(search),
    });
  });
}

/** The LinkedIn job leads (src/jobs/run.ts keeps): freelance / contract Meta ads jobs. */
export function jobLeadRows(state: JobsState): LeadRow[] {
  return Object.values(state.jobs).filter((j) => j.verdict === 'keep' && j.row).map((j) => {
    const r = j.row as Record<string, any>;
    const raw = j.raw ?? {};
    return withHash({
      lead_key: j.id, source: 'job', category: 'job', priority: 1,
      name: str(raw.jobPosterName), headline: str(raw.jobPosterTitle), company: str(r.Company), country: str(r.Country),
      profile_url: str(r['Poster Profile']), company_url: str(r['Company LinkedIn']), post_url: str(r['Job Link']), last_post_url: null,
      emails: str(r['Email (in job post)']), phones: null, looking_for: null, lead_type: str(r.Engagement ? `job: ${r.Engagement}` : 'job'), job_title: str(r['Job Title']),
      tier: str(r.Fit), intent_points: null, need: str(r.Need), why: str(j.reason), first_dm: str(r['First DM']),
      post_text: str(raw.descriptionText), posted_at: iso(raw.postedAt ?? r['Posted At']), found_at: iso(j.at), search: 'LinkedIn Jobs',
    });
  });
}

/** What the sync needs from a database; PgLeadsDb is the real one, tests use a fake. */
export interface LeadsDb {
  ensureSchema(): Promise<void>;
  /** lead_key -> content_hash of every row in the table. */
  hashes(): Promise<Map<string, string>>;
  upsert(rows: LeadRow[]): Promise<void>;
  close(): Promise<void>;
}

export interface DbSyncResult { total: number; added: number; updated: number }

const CHUNK = 500;

/** Send the rows whose content is new or changed. Rows are never deleted. */
export async function syncLeadsDb(db: LeadsDb, rows: LeadRow[]): Promise<DbSyncResult> {
  await db.ensureSchema();
  // The same post can sit in two workbooks: one row per key, the last one wins (Postgres refuses
  // an INSERT ... ON CONFLICT that touches the same row twice).
  const byKey = new Map(rows.map((r) => [r.lead_key, r]));
  const have = await db.hashes();
  const send = [...byKey.values()].filter((r) => have.get(r.lead_key) !== r.content_hash);
  for (let i = 0; i < send.length; i += CHUNK) await db.upsert(send.slice(i, i + CHUNK));
  const added = send.filter((r) => !have.has(r.lead_key)).length;
  return { total: byKey.size, added, updated: send.length - added };
}

/** Postgres through the `postgres` driver. DATABASE_URL is any Postgres URL (Supabase: add ?sslmode=require). */
export class PgLeadsDb implements LeadsDb {
  private readonly sql: any;
  private readonly table: string;

  constructor(sql: any, table = 'leads') {
    if (!/^[a-z_][a-z0-9_]*$/.test(table)) throw new Error(`bad table name "${table}"`);
    this.sql = sql;
    this.table = table;
  }

  static async connect(url: string, table = 'leads'): Promise<PgLeadsDb> {
    const { default: postgres } = await import('postgres');
    // prepare: false so it also works through a transaction pooler (Supabase's port 6543).
    return new PgLeadsDb(postgres(url, { max: 2, prepare: false, connect_timeout: 30, idle_timeout: 5, onnotice: () => {} }), table);
  }

  async ensureSchema(): Promise<void> {
    const cols = NAMES.map((n) => `${n} ${COLUMNS[n]}${n === 'lead_key' ? ' primary key' : ''}`).join(',\n  ');
    await this.sql.unsafe(`create table if not exists ${this.table} (\n  ${cols},\n  created_at timestamptz not null default now(),\n  updated_at timestamptz not null default now()\n)`);
    // A column added to COLUMNS after the table was made is added at the end; nothing is dropped.
    for (const n of NAMES) await this.sql.unsafe(`alter table ${this.table} add column if not exists ${n} ${COLUMNS[n]}`);
    await this.sql.unsafe(`create index if not exists ${this.table}_found_at on ${this.table} (found_at desc)`);
  }

  async hashes(): Promise<Map<string, string>> {
    const rows: { lead_key: string; content_hash: string | null }[] = await this.sql.unsafe(`select lead_key, content_hash from ${this.table}`);
    return new Map(rows.map((r) => [r.lead_key, r.content_hash ?? '']));
  }

  async upsert(rows: LeadRow[]): Promise<void> {
    if (!rows.length) return;
    // One JSON parameter holds the whole chunk: no SQL is built from lead text.
    const list = NAMES.join(', ');
    const types = NAMES.map((n) => `${n} ${COLUMNS[n]}`).join(', ');
    const set = NAMES.filter((n) => n !== 'lead_key').map((n) => `${n} = excluded.${n}`).join(', ');
    await this.sql.unsafe(
      `insert into ${this.table} (${list}) select ${list} from jsonb_to_recordset($1::jsonb) as x(${types})
       on conflict (lead_key) do update set ${set}, updated_at = now()`,
      [JSON.stringify(rows)],
    );
  }

  async close(): Promise<void> { await this.sql.end({ timeout: 5 }); }
}

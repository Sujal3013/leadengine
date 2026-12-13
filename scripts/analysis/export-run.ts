// One run's results in one new Excel file, in the owner's order (3 Dec 2026): buyers' own asks,
// then job board posts, then LinkedIn job leads, and everything that was dropped with the reason.
//   node scripts/analysis/export-run.ts --workbook=<run workbook.xlsx> --since=<ISO start> --out=<file.xlsx> [--budget=<run-budget.json>]
// Reads the run's workbook and output/jobs-leads.json; writes only --out.
import ExcelJS from 'exceljs';
import { readFile } from 'node:fs/promises';
import { indexCandidates } from '../../src/enrichment/engine.ts';
import { JOB_WHY, type JobsState } from '../../src/jobs/rules.ts';
import { DROPPED_BECAUSE } from '../../src/sheet/gsheet.ts';
import { LEADS_VIEW, leadView } from '../../src/storage/layout.ts';
import { XlsxStore } from '../../src/storage/xlsx.ts';

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
const workbook = arg('workbook');
const since = arg('since') ?? '1970-01-01';
const out = arg('out');
if (!workbook || !out) throw new Error('usage: --workbook=<xlsx> --since=<ISO> --out=<xlsx> [--budget=<json>]');

const t = await new XlsxStore({ path: workbook }).load();
const idx = indexCandidates(t);
const now = new Date();
const posts = t.posts.filter((p) => p.fetched_at >= since);
const jobsState: JobsState = await readFile('output/jobs-leads.json', 'utf8').then(JSON.parse).catch(() => ({ jobs: {} }));
const jobs = Object.values(jobsState.jobs).filter((j) => j.at >= since);
const budget = arg('budget') ? await readFile(arg('budget')!, 'utf8').then(JSON.parse).catch(() => null) : null;

const wb = new ExcelJS.Workbook();
wb.creator = 'leadengine';
const sheet = (name: string, header: string[], rows: Record<string, unknown>[], widths: Record<string, number> = {}) => {
  const ws = wb.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = header.map((h) => ({ header: h, key: h, width: widths[h] ?? 16 }));
  for (const r of rows) ws.addRow(header.map((h) => {
    const v = r[h];
    return v === null || v === undefined ? '' : typeof v === 'string' ? v.slice(0, 32000) : v;
  }));
  ws.getRow(1).font = { bold: true };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: header.length } };
  return ws;
};

// Leads made in this run (their post was fetched in it), newest first.
const runPostUrls = new Set(posts.filter((p) => p.lead_id).map((p) => p.post_url));
const leadRows = t.leads.filter((l) => runPostUrls.has(l.post_url ?? '')).map((l) => leadView(l, t, idx, now))
  .sort((a, b) => Number(a.age_days ?? 99) - Number(b.age_days ?? 99));
// First email + LinkedIn drafts (scripts/ops/drafts.ts), by lead key: shown next to each lead.
const drafts: Record<string, any> = await readFile('output/drafts.json', 'utf8').then(JSON.parse).catch(() => ({}));
const DRAFT_COLS = ['Email Subject', 'Email Draft', 'LinkedIn Note', 'LinkedIn DM'];
const withDrafts = (row: Record<string, unknown>, key: string): Record<string, unknown> => {
  const d = drafts[key];
  return d ? { ...row, 'Email Subject': d.email_subject, 'Email Draft': d.email_body, 'LinkedIn Note': d.linkedin_note, 'LinkedIn DM': d.linkedin_dm } : row;
};
const viewRow = (v: Record<string, unknown>) => withDrafts(Object.fromEntries(LEADS_VIEW.map((c) => [c.h, v[c.k]])), String(v.post_url ?? ''));
const leadHeader = ['Priority', 'Post Age (days)', 'Tier', 'Name', 'Company Name', 'Country', 'Looking For', 'Lead Type', 'Intent Points', 'Email(s)', 'Phone Number(s)', 'LinkedIn Post Link', ...DRAFT_COLS, 'Why', 'First DM', 'Content', 'Last LinkedIn Post Link'];
const leadWidths = { Content: 60, Why: 45, 'First DM': 45, 'LinkedIn Post Link': 40, 'Last LinkedIn Post Link': 30, Name: 22, 'Company Name': 22, 'Email Subject': 30, 'Email Draft': 60, 'LinkedIn Note': 45, 'LinkedIn DM': 50 };
const buyers = leadRows.filter((v) => v.priority !== '2 - Job board').map(viewRow);
const boards = leadRows.filter((v) => v.priority === '2 - Job board').map(viewRow);

const jobKeeps = jobs.filter((j) => j.verdict === 'keep' && j.row).map((j) => withDrafts(j.row!, j.id));
const jobHeader = jobKeeps.length ? [...Object.keys(jobs.find((j) => j.verdict === 'keep' && j.row)!.row!).filter((h) => h !== 'Status' && h !== 'Added On'), ...DRAFT_COLS] : ['Job Title'];

const droppedPosts = posts.filter((p) => !p.lead_id).map((p) => ({
  'Dropped Because': DROPPED_BECAUSE[p.verdict] ?? p.verdict, Verdict: p.verdict, 'Posted At': String(p.posted_at).slice(0, 10),
  Author: p.author_name, Headline: p.headline, Country: p.country, Reason: p.reason, 'Post URL': p.post_url, Query: p.query, 'Post Text': p.text,
}));
const droppedJobs = jobs.filter((j) => j.verdict !== 'keep' && j.raw).map((j) => ({
  'Dropped Because': JOB_WHY[j.verdict] ?? j.verdict, Verdict: j.verdict, 'AI Read': j.reason,
  'Job Title': j.raw.title, Company: j.raw.companyName, Location: j.raw.location, 'Type Label': j.raw.employmentType,
  'Posted At': String(j.raw.postedAt ?? '').slice(0, 10), 'Job Link': String(j.raw.link ?? '').split('?')[0],
}));

const count = <T>(xs: T[], key: (x: T) => string) => [...xs.reduce((m, x) => m.set(key(x), (m.get(key(x)) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1]);
const aiUsd = t.spend.filter((s) => s.at >= since && s.source.startsWith('claude')).reduce((a, s) => a + s.usd, 0);
const summary: [string, unknown][] = [
  ['Run started', since], ['Report made', now.toISOString()],
  ['Apify spent this run (USD)', budget ? `${budget.spent} of ${budget.limit}` : 'n/a'],
  ['AI spent on posts (USD)', Math.round(aiUsd * 1000) / 1000],
  ['', ''],
  ['Buyer leads (Priority 1)', buyers.length], ['Job board leads (Priority 2)', boards.length], ['LinkedIn job leads', jobKeeps.length],
  ['  of which Strong', jobKeeps.filter((r) => r.Fit === 'Strong').length],
  ['Buyer + job board leads with an email', leadRows.filter((v) => v.emails).length], ['... with a phone', leadRows.filter((v) => v.phones).length],
  ['', ''], ['Posts bought this run', posts.length], ['Jobs fetched (new) this run', jobs.length],
  ['', ''], ['Posts by verdict', ''], ...count(posts, (p) => `  ${p.verdict}`),
  ['', ''], ['Jobs by verdict', ''], ...count(jobs, (j) => `  ${j.verdict}`),
];
const s = wb.addWorksheet('Summary');
s.columns = [{ header: 'What', key: 'a', width: 40 }, { header: 'Value', key: 'b', width: 30 }];
for (const [a, b] of summary) s.addRow([a, b]);
s.getRow(1).font = { bold: true };

sheet('Buyer Leads', leadHeader, buyers, leadWidths);
sheet('Job Board Leads', leadHeader, boards, leadWidths);
sheet('LinkedIn Job Leads', jobHeader, jobKeeps, { 'Job Title': 34, Need: 40, 'First DM': 45, 'Job Link': 35, 'Who To DM': 28, 'Email Subject': 30, 'Email Draft': 60, 'LinkedIn Note': 45, 'LinkedIn DM': 50 });
sheet('Dropped Posts', Object.keys(droppedPosts[0] ?? { 'Dropped Because': '' }), droppedPosts, { 'Dropped Because': 34, Reason: 45, 'Post Text': 60, 'Post URL': 35 });
sheet('Dropped Jobs', Object.keys(droppedJobs[0] ?? { 'Dropped Because': '' }), droppedJobs, { 'Dropped Because': 34, 'AI Read': 40, 'Job Title': 34, 'Job Link': 35 });
await wb.xlsx.writeFile(out);
console.log(`wrote ${out}: ${buyers.length} buyer leads, ${boards.length} job board leads, ${jobKeeps.length} job leads, ${droppedPosts.length} dropped posts, ${droppedJobs.length} dropped jobs`);

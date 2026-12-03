// Pilot (Nov 2026): LinkedIn Jobs as a second lead source. Companies posting a freelance,
// contract or part-time Meta ads / paid social role are buyers of the work, and the poster
// or the company's marketing head can be DM'd. Staffing agencies, full-time roles and the
// excluded countries are dropped by the AI judge.
//
//   node src/jobs/run.ts [r86400|r604800]      last 24h (default) or last week
//
// State: output/jobs-leads.json (every job judged, so none is paid for twice).
// Sheet: tab "Jobs - Freelance & Contract", new rows highlighted.
import { readFile, writeFile } from 'node:fs/promises';
import { countryCodes } from '../discovery/location.ts';
import { ClaudeLlm } from '../discovery/llm.ts';
import { stamp, upsertTab } from '../sheet/gsheet.ts';
import { loadConfig } from '../config.ts';
import { ApifyRunError, apifyRun, readDataset } from '../shared/apify-run.ts';
import { RunBudget } from '../shared/budget.ts';
import type { InputSpec } from '../storage/workbook.ts';
import { companyKeys, jobContactEmails, jobFit, jobPrefilter, JOB_SYSTEM, JOB_WHY, JobSchema, jobUserText, jobVerdict, keptCompanies, marksToSend, type JobRead, type Judged, type JobsState } from './rules.ts';

try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const env = process.env as Record<string, string>;
const REJUDGE = process.argv.includes('--rejudge');
const TPR = process.argv.slice(2).find((a) => /^r\d+$/.test(a)) ?? 'r86400';
const STATE = 'output/jobs-leads.json';
const TAB = 'Jobs - Freelance & Contract';
const FILTERED_TAB = 'Jobs - Filtered Out';
// What to search lives in the input file (its "jobs" block and "exclude_locations"), next to
// the posts search, so one file holds every search setting: --input=<file>, default the
// current search. The defaults below are what was built in until 29 Nov 2026.
const INPUT = process.argv.find((a) => a.startsWith('--input='))?.slice(8) ?? 'inputs/meta-ads-buyers.json';
const spec: InputSpec = await readFile(INPUT, 'utf8').then(JSON.parse).catch(() => ({}));
// LinkedIn caps each search, so the main markets get their own search on top of the worldwide one.
const GEOS: Record<string, string> = spec.jobs?.markets ?? { Worldwide: '92000000', USA: '103644278', UK: '101165590', Canada: '101174742', UAE: '104305776', Australia: '101452733', 'Saudi Arabia': '100459316' };
const KEYWORDS = spec.jobs?.keywords ?? ['meta ads', 'facebook ads', 'media buyer', 'paid social', 'performance marketing', 'paid media', 'freelance media buyer', 'meta ads specialist'];
const EXCLUDED = countryCodes(spec.exclude_locations ?? ['India', 'Pakistan', 'Bangladesh', 'Sri Lanka']);
const PER_KEYWORD = spec.jobs?.per_keyword ?? 100;
const OK_LANGUAGES = loadConfig().discovery.okLanguages;
const ALLOW_MIXED_GAMBLING = loadConfig().discovery.allowMixedGambling;
const DROP_HIGH_RISK = loadConfig().discovery.dropHighRisk;
console.log(`jobs search from ${INPUT}: ${KEYWORDS.length} keywords x ${Object.keys(GEOS).length} markets, up to ${PER_KEYWORD} each; excluded ${EXCLUDED.join(', ')}`);

const state: JobsState = await readFile(STATE, 'utf8').then(JSON.parse).catch(() => ({ jobs: {} }));
state.marks ??= {};
// Saves one at a time: the judges below checkpoint while others are still running.
let saving = Promise.resolve();
const save = () => (saving = saving.then(() => writeFile(STATE, JSON.stringify(state, null, 1))));
const sheet = env.SHEET_WEBAPP_URL && env.SHEET_SECRET ? { url: env.SHEET_WEBAPP_URL, secret: env.SHEET_SECRET } : null;

// 1. fetch: public LinkedIn job search, worldwide plus one search per main market (GEOS), newest first,
// contract / part-time / temporary (f_JT=C,P,T; LinkedIn does not always honour it).
// One Apify run per market, one at a time (parallel runs were aborted on this plan), each
// started and polled rather than run-sync, which stops at 5 minutes (src/shared/apify-run.ts).
// The Apify money of the whole run (APIFY_RUN_BUDGET_USD, default $2; shared with the posts
// step through APIFY_RUN_BUDGET_FILE). 27 Nov: one 24 h run fetched 1,844 jobs, ≈$3.7.
const budget = RunBudget.fromEnv();
// Never below the free-plan price: the limit per keyword is set from it before the run, and a
// lower guess (the Starter price) let a full answer cost twice the budget (3 Dec 2026, when the
// account went back to the free plan mid-day).
const JOB_USD = Math.max(Number(env.APIFY_USD_PER_JOB ?? 0.002) || 0.002, 0.002);
async function fetchGeo(name: string, geo: string): Promise<any[]> {
  // Jobs per keyword shrink so that even a full answer (every keyword at its limit) fits.
  const per = Math.min(PER_KEYWORD, Math.floor((budget.left() + 1e-9) / (KEYWORDS.length * JOB_USD)));
  if (per < 1) {
    console.log(`  ${name}: skipped, Apify run budget used ($${budget.used.toFixed(2)} of $${budget.limit})`);
    return [];
  }
  const urls = KEYWORDS.map((k) => `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(`"${k}"`)}&f_JT=C%2CP%2CT&f_TPR=${TPR}&sortBy=DD&geoId=${geo}`);
  const worst = per * KEYWORDS.length * JOB_USD;
  try {
    const r = await apifyRun('curious_coder~linkedin-jobs-scraper', { urls, limitPerSource: per, scrapeCompany: false }, { token: env.APIFY_TOKEN });
    budget.add(Math.max(r.usd, r.items.length * JOB_USD));
    console.log(`  ${name}: ${r.items.length} jobs, $${r.usd.toFixed(3)} (up to ${per} per keyword; run budget $${budget.used.toFixed(2)} of $${budget.limit})`);
    return r.items;
  } catch (e: any) {
    // Whatever the failure, the money counts: the run's own cost when known, else the worst case.
    budget.add(e instanceof ApifyRunError ? Math.max(e.usd, 0) || worst : worst);
    const later = e instanceof ApifyRunError && e.datasetId ? ` · its jobs can be read later: --from-datasets=${e.datasetId}` : '';
    console.log(`  ${name}: failed (${String(e?.message ?? e).slice(0, 160)})${later}`);
    return [];
  }
}
// --from-datasets=<id,id>: jobs a run already paid for, read from Apify's datasets (free).
const fromDatasets = process.argv.find((a) => a.startsWith('--from-datasets='))?.slice(16).split(',').filter(Boolean) ?? [];
const only = process.argv.find((a) => a.startsWith('--geos='))?.slice(7).split(',');
const items: any[] = [];
// --no-fetch: no Apify call (e.g. only --backfill the sheet).
for (const id of fromDatasets) {
  const got = await readDataset(id, { token: env.APIFY_TOKEN });
  console.log(`  dataset ${id}: ${got.length} jobs (already paid for)`);
  items.push(...got);
}
if (!process.argv.includes("--no-fetch") && !fromDatasets.length) for (const [name, geo] of Object.entries(GEOS)) if (!only || only.includes(name)) items.push(...await fetchGeo(name, geo));
// Jobs already in the sheet, so a re-check that drops one can mark it there.
const legacy: JobsState = await readFile('output/jobs-leads.v1.json', 'utf8').then(JSON.parse).catch(() => ({ jobs: {} }));
const before = new Set([...Object.values(state.jobs), ...Object.values(legacy.jobs)].filter((x) => x.verdict === 'keep').map((x) => x.id));
// The fetched jobs are paid for: they are saved before any judging, as "unjudged", so a
// crash or a stop does not throw them away (27 Nov: $3.7 of jobs sat only in memory for
// 15 minutes). Unjudged jobs from an earlier run are judged now, without a new fetch.
let added = 0;
for (const j of items) {
  const id = String(j?.id ?? '');
  if (!id || state.jobs[id]) continue;
  state.jobs[id] = { id, verdict: 'unjudged', reason: 'fetched, not judged yet', at: new Date().toISOString(), raw: j };
  added++;
}
if (added) await save();
// --rejudge: every stored job is judged again with today's rules (AI cost only).
const stored = REJUDGE ? Object.values(state.jobs).filter((x) => x.raw).map((x) => x.raw) : [];
const pending = Object.values(state.jobs).filter((x) => x.verdict === 'unjudged' && x.raw).map((x) => x.raw);
const fresh = [...new Map([...pending, ...stored].map((j) => [String(j.id), j])).values()];
console.log(`jobs: ${items.length} fetched, ${added} new, ${fresh.length} to judge`);

// 2. judge
const llm = new ClaudeLlm(env.ANTHROPIC_API_KEY);
// Companies already kept (by jobs not being judged now): a second job from one of them is
// the same DM, so it goes to the Filtered Out tab instead of the leads tab.
const judgingNow = new Set(fresh.map((j) => String(j.id)));
const keptBy = keptCompanies(Object.values(state.jobs).filter((x) => !judgingNow.has(x.id)));
let usd = 0;
let judged = 0;
async function judge(j: any): Promise<void> {
  const id = String(j.id);
  // Free word rules first: internships and plain full-time jobs never reach the AI.
  const pre = jobPrefilter(j);
  if (pre) {
    state.jobs[id] = { id, verdict: pre.verdict, reason: pre.reason, at: new Date().toISOString(), raw: j };
    return;
  }
  let g: JobRead;
  try {
    const r = await llm.json({ model: env.GATE_MODEL ?? 'claude-haiku-5-5', system: JOB_SYSTEM, user: jobUserText(j), schema: JobSchema, effort: 'low', maxTokens: 1500 });
    g = r.data;
    usd += r.usd;
  } catch (e: any) {
    // The raw job stays, so --rejudge can try it again.
    state.jobs[id] = { id, verdict: 'unclassified', reason: String(e?.message ?? e).slice(0, 200), at: new Date().toISOString(), raw: j };
    return;
  }
  const cc = g.company_country?.trim().toUpperCase() ?? null;
  let verdict = jobVerdict(g, EXCLUDED, OK_LANGUAGES, ALLOW_MIXED_GAMBLING, DROP_HIGH_RISK);
  // Checked and claimed with no await in between, so two parallel judges cannot both keep one company.
  const keys = companyKeys(j);
  const sameAs = verdict === 'keep' ? keys.map((k) => keptBy.get(k)).find((x) => x && x !== id) : undefined;
  if (sameAs) verdict = 'repeat_company';
  if (verdict === 'keep') for (const k of keys) if (!keptBy.has(k)) keptBy.set(k, id);
  const row = verdict !== 'keep' ? undefined : {
    'Added On': stamp(new Date()), Status: '',
    Fit: jobFit(g), Language: g.language,
    'Job Title': j.title, Company: j.companyName, 'Company Type': g.employer_type === 'direct_company' ? 'Brand / company' : 'Agency (for its clients)',
    Country: cc ?? '', Engagement: g.engagement, Remote: g.remote_ok ? 'yes' : '', 'Posted At': String(j.postedAt ?? '').slice(0, 10),
    'Who To DM': j.jobPosterName ? `${j.jobPosterName}${j.jobPosterTitle ? ` (${j.jobPosterTitle})` : ''}` : `Founder / Head of Marketing at ${j.companyName}`,
    'Poster Profile': j.jobPosterProfileUrl ?? '', 'Company LinkedIn': String(j.companyLinkedinUrl ?? '').split('?')[0],
    'Email (in job post)': jobContactEmails(j.descriptionText).join(', '),
    Need: g.what_they_need, 'First DM': g.first_dm, 'Job Link': String(j.link ?? '').split('?')[0], 'Job Key': id,
  };
  state.jobs[id] = { id, verdict, reason: `${g.employer_type} · ${g.engagement} · role:${g.primary_role} · ${cc ?? '?'} · ads:${g.paid_ads_share}${g.employment_contract ? ' · employment contract' : ''}${sameAs ? ` · same company as job ${sameAs}` : ''}`, at: new Date().toISOString(), row, raw: j };
}
// Five AI calls at a time; the state is saved every 50 jobs, so a stop loses little AI work.
let next = 0;
await Promise.all(Array.from({ length: 5 }, async () => {
  while (next < fresh.length) {
    await judge(fresh[next++]);
    if (++judged % 50 === 0) { await save(); console.log(`  judged ${judged}/${fresh.length}`); }
  }
}));
await save();

// 3. report + sheet
const now = fresh.map((j) => state.jobs[String(j.id)]);
const keeps = now.filter((x) => x.verdict === 'keep' && x.row).map((x) => x.row!);
const counts = new Map<string, number>();
for (const x of now) counts.set(x.verdict, (counts.get(x.verdict) ?? 0) + 1);
console.log(`judged ${now.length}: ${[...counts].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} ${n}`).join(', ')} | AI $${usd.toFixed(3)}`);
if (keeps.length && sheet) {
  const r = await upsertTab(sheet, TAB, 'Job Key', Object.keys(keeps[0]), keeps, ['Added On', 'Status']);
  console.log(`google sheet <- "${TAB}": ${r.added} new (rows ${r.rows || '-'}), ${r.total} in the tab`);
  // A full row carries its own Fit, so any earlier "Weak - skip" on it is gone.
  for (const k of keeps) delete state.marks![String(k['Job Key'])];
}
// Jobs in the sheet that today's rules no longer keep: marked, not deleted. Each mark is sent once.
const marks = marksToSend(before, state.jobs, state.marks);
if (marks.length && sheet) {
  await upsertTab(sheet, TAB, 'Job Key', ['Job Key', 'Fit'], marks.map((m) => ({ 'Job Key': m.id, Fit: m.fit })));
  for (const m of marks) state.marks![m.id] = m.fit;
  console.log(`google sheet: ${marks.length} earlier rows re-checked and marked (${[...new Set(marks.map((m) => m.fit))].join('; ')})`);
}
await save();
// Every job the rules dropped, with the reason, so a person can check the filter and pick
// any that are worth a DM after all. --backfill sends every stored one, not only today's.
const filteredRow = (x: Judged) => {
  const j = x.raw ?? {};
  const [type, engagement, role, cc] = x.reason.split(' · ');
  return {
    'Added On': stamp(new Date()), Status: '', 'Dropped Because': JOB_WHY[x.verdict] ?? x.verdict,
    'AI Read': `${type ?? ''} · ${engagement ?? ''} · ${String(role ?? '').replace('role:', '')}`,
    'Job Title': j.title ?? '', Company: j.companyName ?? '', Country: cc && cc !== '?' ? cc : '', Location: j.location ?? '',
    'Posted At': String(j.postedAt ?? '').slice(0, 10), 'Who To DM': j.jobPosterName ?? '', 'Poster Profile': j.jobPosterProfileUrl ?? '',
    'Company LinkedIn': String(j.companyLinkedinUrl ?? '').split('?')[0], 'Job Link': String(j.link ?? '').split('?')[0], 'Job Key': x.id,
  };
};
const out = (process.argv.includes('--backfill') ? Object.values(state.jobs) : now).filter((x) => x.verdict !== 'keep' && x.verdict !== 'unjudged' && x.raw);
if (out.length && sheet) {
  let added = 0;
  for (let i = 0; i < out.length; i += 250) {
    const rows = out.slice(i, i + 250).map(filteredRow);
    added += (await upsertTab(sheet, FILTERED_TAB, 'Job Key', Object.keys(rows[0]), rows, ['Added On', 'Status'])).added;
  }
  console.log(`google sheet <- "${FILTERED_TAB}": ${added} new`);
}
for (const k of keeps) console.log(`  + ${k.Country} | ${k['Company Type']} | ${k.Company} | ${k['Job Title']} | ${k.Engagement}`);

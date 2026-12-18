// Pilot (Nov 2026): LinkedIn Jobs as a second lead source. Companies posting a freelance,
// contract or part-time Meta ads / paid social role are buyers of the work, and the poster
// or the company's marketing head can be DM'd. Staffing agencies, full-time roles and the
// excluded countries are dropped by the AI judge.
//
//   node src/jobs/run.ts [r86400|r604800]      last 24h (default) or last week
//
// State: output/jobs-leads.json (every job judged, so none is paid for twice).
// Sheet: the job leads go to the "Leads" tab since 18 Dec 2026 (Priority "4 - LinkedIn job"; the
// ones found before stay in "Jobs - Freelance & Contract"), dropped jobs to "Jobs - Filtered Out".
// --leads-later (run.sh): the job leads are left to the sync step that follows.
import { readFile, writeFile } from 'node:fs/promises';
import { countryCodes } from '../discovery/location.ts';
import { AiUnavailableError, ClaudeLlm } from '../discovery/llm.ts';
import { JOBS_FILTERED_TAB, JOBS_TAB, jobsInLeads, ONE_TAB_FROM, SENT_FILE, SentLog, stamp, syncJobs, upsertTab } from '../sheet/gsheet.ts';
import { loadConfig } from '../config.ts';
import { ApifyRunError, apifyRun, readDataset } from '../shared/apify-run.ts';
import { RunBudget } from '../shared/budget.ts';
import { addToReport } from '../shared/run-report.ts';
import type { InputSpec } from '../storage/workbook.ts';
import { planJobSearches, type JobSearch } from './plan.ts';
import { companyKeys, jobContactEmails, jobFit, jobPrefilter, JOB_SYSTEM, JobSchema, jobUserText, jobVerdict, keptCompanies, marksToSend, type JobRead, type JobsState } from './rules.ts';

try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const env = process.env as Record<string, string>;
const REJUDGE = process.argv.includes('--rejudge');
const TPR = process.argv.slice(2).find((a) => /^r\d+$/.test(a)) ?? 'r86400';
const STATE = 'output/jobs-leads.json';
const TAB = JOBS_TAB;
const leadsLater = process.argv.includes('--leads-later');
// What to search lives in the input file (its "jobs" block and "exclude_locations"), next to
// the posts search, so one file holds every search setting: --input=<file>, default the
// current search. The defaults below are what was built in until 29 Nov 2026.
const INPUT = process.argv.find((a) => a.startsWith('--input='))?.slice(8) ?? 'inputs/meta-ads-buyers.json';
const spec: InputSpec = await readFile(INPUT, 'utf8').then(JSON.parse).catch(() => ({}));
// LinkedIn caps each search, so a market can get its own search on top of the worldwide one. The input
// has only Worldwide since 17 Dec 2026: the six other markets brought 1,522 of the 2,919 jobs bought since
// 3 Dec, 7 of the 47 leads, none of them "Strong", and nothing at all from 12 Dec on.
const GEOS: Record<string, string> = spec.jobs?.markets ?? { Worldwide: '92000000', USA: '103644278', UK: '101165590', Canada: '101174742', UAE: '104305776', Australia: '101452733', 'Saudi Arabia': '100459316' };
const KEYWORDS = spec.jobs?.keywords ?? ['meta ads', 'facebook ads', 'media buyer', 'paid social', 'performance marketing', 'paid media', 'freelance media buyer', 'meta ads specialist'];
// HOME_MAX_SHARE=0 (owner, 17 Dec 2026): no lead from India, whose leads the team finds by hand. Added
// here and not in the input file, where exclude_locations is part of the workbook's signature.
const HOME = loadConfig().discovery.homeCountry, HOME_OFF = loadConfig().discovery.homeMaxShare <= 0;
const LISTED = countryCodes(spec.exclude_locations ?? ['India', 'Pakistan', 'Bangladesh', 'Sri Lanka']);
const EXCLUDED = HOME_OFF && !LISTED.includes(HOME) ? [...LISTED, HOME] : LISTED;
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
// Per market, for the run report (scripts/ops/run-summary.ts).
const markets: { name: string; jobs: number; usd: number; per: number; note?: string }[] = [];
async function fetchGeo(s: JobSearch): Promise<any[]> {
  const { geo, keywords } = s;
  const name = s.kind === 'full' ? s.market : `${s.market} (${s.kind === 'trial' ? 'new words' : 'dry words'})`;
  // Jobs per keyword shrink so that even a full answer (every keyword at its limit) fits.
  const per = Math.min(s.limit, Math.floor((budget.left() + 1e-9) / (keywords.length * JOB_USD)));
  if (per < 1) {
    console.log(`  ${name}: skipped, Apify run budget used ($${budget.used.toFixed(2)} of $${budget.limit})`);
    markets.push({ name, jobs: 0, usd: 0, per: 0, note: 'skipped: run budget used' });
    return [];
  }
  const urls = keywords.map((k) => `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(`"${k}"`)}&f_JT=C%2CP%2CT&f_TPR=${TPR}&sortBy=DD&geoId=${geo}`);
  const worst = per * keywords.length * JOB_USD;
  try {
    const r = await apifyRun('curious_coder~linkedin-jobs-scraper', { urls, limitPerSource: per, scrapeCompany: false }, { token: env.APIFY_TOKEN });
    budget.add(Math.max(r.usd, r.items.length * JOB_USD));
    console.log(`  ${name}: ${r.items.length} jobs, $${r.usd.toFixed(3)} (up to ${per} per keyword; run budget $${budget.used.toFixed(2)} of $${budget.limit})`);
    markets.push({ name, jobs: r.items.length, usd: Math.max(r.usd, r.items.length * JOB_USD), per });
    return r.items;
  } catch (e: any) {
    // Whatever the failure, the money counts: the run's own cost when known, else the worst case.
    budget.add(e instanceof ApifyRunError ? Math.max(e.usd, 0) || worst : worst);
    const later = e instanceof ApifyRunError && e.datasetId ? ` · its jobs can be read later: --from-datasets=${e.datasetId}` : '';
    console.log(`  ${name}: failed (${String(e?.message ?? e).slice(0, 160)})${later}`);
    markets.push({ name, jobs: 0, usd: e instanceof ApifyRunError ? Math.max(e.usd, 0) || worst : worst, per, note: 'failed: ' + String(e?.message ?? e).slice(0, 120) });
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
const llm = new ClaudeLlm(env.ANTHROPIC_API_KEY);
const GATE_MODEL = env.GATE_MODEL ?? 'claude-haiku-5-5';
const fetching = !process.argv.includes('--no-fetch') && !fromDatasets.length;
// Claude must work before Apify bills a single job: with no credits every job bought would be
// left unjudged (14 Dec 2026, when the credits ran out). One tiny call, a fraction of a cent.
if (fetching) {
  try { await llm.ready(GATE_MODEL); } catch (e: any) {
    console.error(`jobs: not searched, ${e?.message ?? e}`);
    await addToReport('jobs', { window: TPR, fetched: 0, new: 0, judged: 0, markets: [], verdicts: {}, ai_usd: 0, apify_usd: 0, leads: [], error: String(e?.message ?? e).slice(0, 200) });
    process.exit(1);
  }
}
if (fetching) for (const s of planJobSearches(state, GEOS, KEYWORDS, PER_KEYWORD)) if (!only || only.includes(s.market)) items.push(...await fetchGeo(s));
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
// Companies already kept (by jobs not being judged now): a second job from one of them is
// the same DM, so it goes to the Filtered Out tab instead of the leads tab.
const judgingNow = new Set(fresh.map((j) => String(j.id)));
const keptBy = keptCompanies(Object.values(state.jobs).filter((x) => !judgingNow.has(x.id)));
let usd = 0;
let judged = 0;
// Claude unavailable mid-run (no credits, key rejected): the jobs not judged yet stay "unjudged"
// and are judged by the next run with no new Apify cost; this step then fails, so the run alerts.
let aiDown: AiUnavailableError | null = null;
async function judge(j: any): Promise<void> {
  const id = String(j.id);
  if (aiDown) return;
  // Free word rules first: internships and plain full-time jobs never reach the AI.
  const pre = jobPrefilter(j);
  if (pre) {
    state.jobs[id] = { id, verdict: pre.verdict, reason: pre.reason, at: new Date().toISOString(), raw: j };
    return;
  }
  let g: JobRead;
  try {
    const r = await llm.json({ model: GATE_MODEL, system: JOB_SYSTEM, user: jobUserText(j), schema: JobSchema, effort: 'low', maxTokens: 1500 });
    g = r.data;
    usd += r.usd;
  } catch (e: any) {
    if (e instanceof AiUnavailableError) { aiDown ??= e; return; } // stays unjudged
    // The raw job stays, so --rejudge can try it again.
    state.jobs[id] = { id, verdict: 'unclassified', reason: String(e?.message ?? e).slice(0, 200), at: new Date().toISOString(), raw: j };
    return;
  }
  // LinkedIn states the job's place even when the text does not.
  if (/\bindia\b/i.test(String(j.location ?? ''))) g.required_country ??= 'IN';
  const cc = g.company_country?.trim().toUpperCase() ?? null;
  let verdict = jobVerdict(g, EXCLUDED, OK_LANGUAGES, ALLOW_MIXED_GAMBLING, DROP_HIGH_RISK, HOME_OFF ? '' : HOME, loadConfig().discovery.noJobsFrom);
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
// The Sheet is best effort here: the jobs are judged and saved, and a failed Sheet call must not
// fail this step (run.sh would retry it and Apify would bill the same jobs again). Rows the Sheet
// did not accept are sent by the next `node src/cli.ts sync` (SentLog), and every row is in the
// Sheet's local copy, output/google-sheet-copy.xlsx, after that sync. Until 13 Dec 2026 only this
// run's jobs were sent, so a failed call lost them from the Sheet for good.
// --backfill sends every stored job again, not only the ones the Sheet does not have.
if (sheet && (keeps.length || now.length || process.argv.includes('--backfill'))) {
  try {
    const sent = await SentLog.load(`output/${SENT_FILE}`);
    const r = await syncJobs(sheet, state, sent, { all: process.argv.includes('--backfill'), leads: !leadsLater });
    console.log(`google sheet <- job leads${leadsLater ? ' (sent by the sync step)' : ''}: ${r.keeps} new | "${JOBS_FILTERED_TAB}": ${r.filtered} new`);
    // A full row carries its own Fit, so any earlier "Weak - skip" on it is gone.
    for (const k of keeps) delete state.marks![String(k['Job Key'])];
  } catch (e: any) {
    console.error(`google sheet: ${e?.message ?? e}. The jobs are saved; the next "node src/cli.ts sync" sends them.`);
  }
}
// Jobs in the sheet that today's rules no longer keep: marked, not deleted. Each mark is sent once
// (a failed call is not recorded, so it is sent on the next jobs run).
// Since 18 Dec 2026 a job lead's row may be in Leads, where its mark goes in "Tier"; one the
// Sheet never got (judged and re-checked between two syncs) has no row to mark.
const marks = marksToSend(before, state.jobs, state.marks);
if (marks.length && sheet) {
  try {
    const sent = await SentLog.load(`output/${SENT_FILE}`);
    const inLeads = jobsInLeads(state, (k) => sent.knows('Leads', k));
    const old = marks.filter((m) => !inLeads.has(m.id) && (sent.knows(TAB, m.id) || Date.parse(state.jobs[m.id]?.at ?? '') < Date.parse(ONE_TAB_FROM)));
    const leads = marks.filter((m) => inLeads.has(m.id));
    if (old.length) await upsertTab(sheet, TAB, 'Job Key', ['Job Key', 'Fit'], old.map((m) => ({ 'Job Key': m.id, Fit: m.fit })), [], false);
    if (leads.length) await upsertTab(sheet, 'Leads', 'Lead Key', ['Lead Key', 'Tier'], leads.map((m) => ({ 'Lead Key': inLeads.get(m.id), Tier: m.fit })), [], false);
    for (const m of marks) state.marks![m.id] = m.fit;
    console.log(`google sheet: ${marks.length} earlier rows re-checked and marked (${[...new Set(marks.map((m) => m.fit))].join('; ')})`);
  } catch (e: any) {
    console.error(`google sheet: marks not sent (${e?.message ?? e}); the next jobs run sends them`);
  }
}
await save();
for (const k of keeps) console.log(`  + ${k.Country} | ${k['Company Type']} | ${k.Company} | ${k['Job Title']} | ${k.Engagement}`);
// For the run report: no company or poster, only what kind of lead each one is.
await addToReport('jobs', {
  window: TPR, fetched: items.length, new: added, judged: now.length, markets,
  verdicts: Object.fromEntries(counts), ai_usd: usd, apify_usd: markets.reduce((a, m) => a + m.usd, 0),
  leads: keeps.map((k) => ({ country: k.Country ?? '', company_type: k['Company Type'] ?? '', engagement: k.Engagement ?? '', fit: k.Fit ?? '', remote: Boolean(k.Remote), email: Boolean(k['Email (in job post)']) })),
  error: aiDown ? `${(aiDown as AiUnavailableError).message} (${Object.values(state.jobs).filter((x) => x.verdict === 'unjudged').length} jobs wait for the next run)` : undefined,
});
if (aiDown) {
  console.error(`jobs: ${(aiDown as AiUnavailableError).message}. The jobs not judged are saved and judged by the next run.`);
  process.exitCode = 1;
}

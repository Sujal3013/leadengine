// The end-of-run summary (scripts/ops/run-summary.ts): what one run of scripts/ops/run.sh did, as
// console lines, a Markdown page for GitHub's run summary ($GITHUB_STEP_SUMMARY) and GitHub
// annotations. Owner, 14 Dec 2026: the workflow log must explain a run (why 1 lead, where the
// money went, what reached the Sheet) without opening the encrypted log. The repo is public: only
// counts, plain reasons, phrases, money and per lead its kind / tier / country / age go out, the
// same as the run report itself (src/shared/run-report.ts).
import { JOB_WHY } from '../jobs/rules.ts';
import { DROPPED_BECAUSE, stamp } from '../sheet/gsheet.ts';
import type { ApifyUsage } from './apify-usage.ts';

type Any = Record<string, any>;

export interface RunMeta {
  start: number;              // epoch seconds, the run's start
  postsFrom: number;          // epoch seconds, where the posts window starts
  jobsFrom: number;
  hours: number;              // RUN_WINDOW_HOURS
  jobs: boolean;              // RUN_JOBS
  failed: string[];           // steps that still failed after their retry
  steps: { name: string; code: number; secs: number }[];  // every try of every step, in order
  budgetUsd: number;          // APIFY_RUN_BUDGET_USD
  budgetUsed: number | null;  // what the run's budget file says was spent
  inr?: number;               // rupees per dollar, for the cost per lead
  apify: ApifyUsage | null;   // the month, read after the run
}

export interface Summary { lines: string[]; markdown: string; annotations: string[] }

const usd = (n: number) => `$${n.toFixed(2)}`;
const sum = (xs: number[]) => xs.reduce((a, b) => a + (Number(b) || 0), 0);
const when = (sec: number) => `${stamp(new Date(sec * 1000)).slice(5)} IST`;
const hoursOf = (from: number, to: number) => Math.round((to - from) / 360) / 10;

/** "buyer", "agency", "job board", "hiring": what kind of lead, in plain words. */
export function leadKind(l: Any): string {
  if (l.priority === '2 - Job board') return 'job board';
  if (l.priority === '3 - Hiring') return 'hiring';
  return l.lead_type === 'agency_partnership' ? 'agency' : 'buyer';
}

/** Verdict counts as "plain reason n", biggest first, leads left out. */
function reasons(counts: Record<string, number>, words: Record<string, string>, skip: string[]): [string, number][] {
  const out = new Map<string, number>();
  for (const [v, n] of Object.entries(counts)) if (!skip.includes(v)) out.set(words[v] ?? v, (out.get(words[v] ?? v) ?? 0) + n);
  return [...out].sort((a, b) => b[1] - a[1]);
}

const LEAD_VERDICTS = ['keep', 'job_board', 'hiring_lead', 'repeat_author'];

export function summarize(report: Any, m: RunMeta): Summary {
  const posts: Any[] = report.posts ?? [];
  const jobs: Any[] = report.jobs ?? [];
  const sync: Any | undefined = (report.sync ?? []).at(-1); // the last try says where things stand
  const lines: string[] = [];
  const md: string[] = [];
  const notes: string[] = [];
  const now = Math.floor(Date.now() / 1000);

  // -- outcome and window
  const ok = m.failed.length === 0;
  const paidSkipped = m.steps.some((s) => s.name === 'apify-limit');
  const postsCatchUp = m.postsFrom < m.start - m.hours * 3600 - 300;
  const jobsCatchUp = m.jobs && m.jobsFrom < m.start - m.hours * 3600 - 300;
  const stepText = m.steps.filter((s) => s.name !== 'apify-limit').map((s) => `${s.name} ${s.code === 0 ? 'ok' : `FAILED (exit ${s.code})`} ${Math.round(s.secs / 60 * 10) / 10} min`).join(', ');
  lines.push(`Result      ${ok ? 'OK' : `FAILED: ${m.failed.join(', ')}`}${paidSkipped ? ' (Apify limit reached: no search this run)' : ''}`);
  lines.push(`Steps       ${stepText || '-'}`);
  lines.push(`Window      posts ${when(m.postsFrom)} -> ${when(m.start)} (${hoursOf(m.postsFrom, m.start)} h${postsCatchUp ? ', catch-up' : ''})${m.jobs ? ` | jobs ${hoursOf(m.jobsFrom, m.start)} h${jobsCatchUp ? ', catch-up' : ''}` : ' | jobs off'}`);
  md.push(`## leadengine run: ${ok ? '✅ OK' : `❌ failed (${m.failed.join(', ')})`}`, '');
  md.push('| | |', '|---|---|');
  md.push(`| Window (posts) | ${when(m.postsFrom)} → ${when(m.start)} (${hoursOf(m.postsFrom, m.start)} h${postsCatchUp ? ', catch-up after a late or failed run' : ''}) |`);
  md.push(`| Jobs | ${m.jobs ? `${hoursOf(m.jobsFrom, m.start)} h${jobsCatchUp ? ', catch-up' : ''}` : 'off'} |`);
  md.push(`| Steps | ${stepText || '-'} |`);
  if (paidSkipped) md.push('| Apify | monthly limit reached: posts and jobs were not searched |');
  md.push('');
  if (!ok) notes.push(`::error title=Run failed::${m.failed.join(', ')} failed${m.steps.length > new Set(m.steps.map((s) => s.name)).size ? ', also on the retry' : ''}. The full log is in the run-output artifact (encrypted).`);
  if (postsCatchUp) notes.push(`::notice title=Catch-up::posts searched ${hoursOf(m.postsFrom, m.start)} h back (the last successful run started ${when(m.postsFrom)}).`);
  if (paidSkipped) notes.push('::warning title=Apify limit reached::posts and jobs were skipped; raise the Apify plan or limit.');

  // -- leads
  const postLeads: Any[] = posts.flatMap((p) => p.leads ?? []);
  const jobLeads: Any[] = jobs.flatMap((j) => j.leads ?? []);
  const byKind = new Map<string, number>();
  for (const l of postLeads) byKind.set(leadKind(l), (byKind.get(leadKind(l)) ?? 0) + 1);
  const kindText = [...byKind].map(([k, n]) => `${k} ${n}`).join(', ');
  lines.push(`Leads       ${postLeads.length} from posts${kindText ? ` (${kindText})` : ''}${m.jobs ? `, ${jobLeads.length} from jobs` : ''}`);
  postLeads.forEach((l, i) => lines.push(`  ${i + 1}. ${leadKind(l)} | ${l.tier || '-'} | ${l.country || '?'} | wants ${l.looking_for || '?'} | intent ${l.intent ?? '-'} | ${l.age_days ?? '?'} d old | email ${l.email ? 'yes' : 'no'}, phone ${l.phone ? 'yes' : 'no'}`));
  jobLeads.forEach((l, i) => lines.push(`  J${i + 1}. job | ${l.fit || '-'} | ${l.country || '?'} | ${l.company_type || '?'} | ${l.engagement || '?'}${l.remote ? ' | remote' : ''} | email ${l.email ? 'yes' : 'no'}`));
  md.push(`### Leads: ${postLeads.length + jobLeads.length} new`, '');
  // The owner's target: at most 40% of the leads from India (16 Dec 2026), none since 17 Dec.
  const allLeads = [...postLeads, ...jobLeads];
  if (allLeads.length) {
    const india = allLeads.filter((l) => l.country === 'IN').length, unknown = allLeads.filter((l) => !l.country).length;
    const pct = (n: number) => `${Math.round((n / allLeads.length) * 100)}%`;
    const waiting = sum(posts.map((p) => p.verdicts?.over_share));
    // Since 17 Dec 2026 (HOME_MAX_SHARE=0) no lead is from India: then India is not named at all.
    const mix = `${india ? `India ${india} (${pct(india)}), ` : ''}abroad ${allLeads.length - india - unknown} (${pct(allLeads.length - india - unknown)})${unknown ? `, country unknown ${unknown}` : ''}${waiting ? ` | ${waiting} more from India wait for the next run` : ''}`;
    lines.push(`Countries   ${mix}`);
    md.push(`**Countries:** ${mix}`, '');
  }
  if (postLeads.length || jobLeads.length) {
    md.push('| # | Kind | Tier / fit | Country | Wants | Intent | Post age | Email | Phone |', '|---|---|---|---|---|---|---|---|---|');
    postLeads.forEach((l, i) => md.push(`| ${i + 1} | ${leadKind(l)} | ${l.tier || '-'} | ${l.country || '?'} | ${l.looking_for || '?'} | ${l.intent ?? '-'} | ${l.age_days ?? '?'} d | ${l.email ? '✅' : '–'} | ${l.phone ? '✅' : '–'} |`));
    jobLeads.forEach((l, i) => md.push(`| J${i + 1} | job (${l.engagement || '?'}) | ${l.fit || '-'} | ${l.country || '?'} | ${l.company_type || '?'} | - | - | ${l.email ? '✅' : '–'} | – |`));
    md.push('', 'Names, profiles and companies are in the Google Sheet and the run-output artifact, not here (public repo).', '');
  } else md.push('No new leads this run.', '');
  if (!postLeads.length && !jobLeads.length && !paidSkipped && ok) notes.push('::notice title=No new leads::see the drop reasons and phrases in the run summary.');

  // -- posts funnel
  if (posts.length) {
    const verdicts: Record<string, number> = {};
    for (const p of posts) for (const [v, n] of Object.entries(p.verdicts ?? {})) verdicts[v] = (verdicts[v] ?? 0) + Number(n);
    const fetched = sum(posts.map((p) => p.fetched)), fresh = sum(posts.map((p) => p.fresh));
    const phrases = new Map<string, { posts: number; leads: number }>();
    for (const p of posts) for (const x of p.phrases ?? []) {
      const y = phrases.get(x.q) ?? { posts: 0, leads: 0 };
      y.posts += x.posts; y.leads += x.leads;
      phrases.set(x.q, y);
    }
    const searched = Math.max(...posts.map((p) => Number(p.queries) || 0));
    const withPosts = phrases.size, withLeads = [...phrases.values()].filter((x) => x.leads).length;
    const drops = reasons(verdicts, DROPPED_BECAUSE, LEAD_VERDICTS);
    lines.push(`Posts       ${fetched} found, ${fresh} new (not seen before) -> ${postLeads.length} leads`);
    lines.push(`Dropped     ${drops.map(([r, n]) => `${r} ${n}`).join(' · ') || '-'}`);
    lines.push(`Phrases     ${searched} searched: ${withPosts} brought posts, ${Math.max(0, searched - withPosts)} brought none, ${withLeads} brought leads`);
    for (const p of posts) if (p.error) { lines.push(`Search error ${p.error}`); notes.push(`::error title=Post search failed::${p.error}`); }
    for (const p of posts) if (p.note) { lines.push(`Note        ${p.note}`); notes.push(`::warning title=Search cut short::${p.note}`); }
    md.push(`### Posts: ${fetched} found, ${fresh} new → ${postLeads.length} leads`, '');
    md.push(`${searched} phrases searched: **${withPosts}** brought posts, **${Math.max(0, searched - withPosts)}** brought none, **${withLeads}** brought leads.`, '');
    if (drops.length) {
      md.push('| Why posts were dropped | Posts |', '|---|---|');
      for (const [r, n] of drops) md.push(`| ${r} | ${n} |`);
      md.push('');
    }
    const top = [...phrases].sort((a, b) => b[1].leads - a[1].leads || b[1].posts - a[1].posts);
    if (top.length) {
      md.push('<details><summary>Posts and leads per phrase</summary>', '', '| Phrase | Posts | Leads |', '|---|---|---|');
      for (const [q, x] of top) md.push(`| ${q} | ${x.posts} | ${x.leads} |`);
      md.push('', '</details>', '');
    }
    const learned: string[] = posts.flatMap((p) => p.learned ?? []);
    if (learned.length) {
      lines.push(`Learned     ${learned.join(' · ')}`);
      md.push('### What the search learned', '', ...learned.map((x) => `- ${x}`), '');
    }
    if (top.length) {
      lines.push('::group::Posts and leads per phrase (phrases with no posts are left out)');
      for (const [q, x] of top) lines.push(`  ${String(x.posts).padStart(3)} posts ${String(x.leads).padStart(2)} leads  ${q}`);
      lines.push('::endgroup::');
    }
  }

  // -- jobs funnel
  if (jobs.length) {
    const verdicts: Record<string, number> = {};
    for (const j of jobs) for (const [v, n] of Object.entries(j.verdicts ?? {})) verdicts[v] = (verdicts[v] ?? 0) + Number(n);
    const fetched = sum(jobs.map((j) => j.fetched)), fresh = sum(jobs.map((j) => j.new));
    const drops = reasons(verdicts, JOB_WHY, ['keep']);
    const markets = jobs.flatMap((j) => j.markets ?? []);
    lines.push(`Jobs        ${fetched} found, ${fresh} new -> ${jobLeads.length} leads | markets: ${markets.map((x: Any) => `${x.name} ${x.jobs}${x.note ? ` (${x.note})` : ''}`).join(', ')}`);
    lines.push(`Jobs drop   ${drops.map(([r, n]) => `${r} ${n}`).join(' · ') || '-'}`);
    for (const j of jobs) if (j.error) { lines.push(`Jobs error  ${j.error}`); notes.push(`::error title=Jobs not judged::${j.error}`); }
    md.push(`### Jobs: ${fetched} found, ${fresh} new → ${jobLeads.length} leads`, '');
    md.push('| Market | Jobs | Apify |', '|---|---|---|');
    for (const x of markets) md.push(`| ${x.name} | ${x.jobs}${x.note ? ` (${x.note})` : ''} | ${usd(Number(x.usd) || 0)} |`);
    md.push('');
    if (drops.length) {
      md.push('| Why jobs were dropped | Jobs |', '|---|---|');
      for (const [r, n] of drops) md.push(`| ${r} | ${n} |`);
      md.push('');
    }
  }

  // -- money
  const spend: Record<string, number> = {};
  for (const p of posts) for (const [s, n] of Object.entries(p.spend ?? {})) spend[s] = (spend[s] ?? 0) + Number(n);
  const apifyPosts = sum(Object.entries(spend).filter(([s]) => s.startsWith('apify')).map(([, n]) => n));
  const aiPosts = sum(Object.entries(spend).filter(([s]) => s.startsWith('claude')).map(([, n]) => n));
  const apifyJobs = sum(jobs.map((j) => j.apify_usd)), aiJobs = sum(jobs.map((j) => j.ai_usd));
  const parts = Object.entries(spend).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${usd(n)}`).join(', ');
  lines.push(`Money       Apify ${usd(apifyPosts + apifyJobs)} (posts ${usd(apifyPosts)}, jobs ${usd(apifyJobs)}) · Claude ${usd(aiPosts + aiJobs)} · run budget ${m.budgetUsed === null ? '?' : usd(m.budgetUsed)} of ${usd(m.budgetUsd)}${parts ? ` | ${parts}` : ''}`);
  // The owner's target (17 Dec 2026): Rs 10 a lead.
  const total = apifyPosts + apifyJobs + aiPosts + aiJobs;
  const each = (n: number, k: number) => `$${(n / k).toFixed(3)}${m.inr ? ` (Rs ${((n / k) * m.inr).toFixed(1)})` : ''}`;
  if (total > 0) {
    const cost = [
      allLeads.length ? `${each(total, allLeads.length)} a lead` : `${usd(total)} and no leads`,
      postLeads.length ? `posts ${each(apifyPosts + aiPosts, postLeads.length)}` : '',
      m.jobs && jobLeads.length ? `jobs ${each(apifyJobs + aiJobs, jobLeads.length)}` : '',
    ].filter(Boolean).join(', ');
    lines.push(`Cost        ${cost}`);
    md.push(`**Cost per lead:** ${cost}`, '');
  }
  md.push('### Money', '', '| | Posts | Jobs | Total |', '|---|---|---|---|');
  md.push(`| Apify | ${usd(apifyPosts)} | ${usd(apifyJobs)} | ${usd(apifyPosts + apifyJobs)} |`);
  md.push(`| Claude | ${usd(aiPosts)} | ${usd(aiJobs)} | ${usd(aiPosts + aiJobs)} |`);
  md.push(`| Run budget (Apify) | | | ${m.budgetUsed === null ? '?' : usd(m.budgetUsed)} of ${usd(m.budgetUsd)} |`);
  if (m.apify?.ok) {
    const a = m.apify;
    lines.push(`Apify month ${usd(a.used)} of ${usd(a.max)} used, ${usd(a.left)} left${a.resets ? `, resets after ${a.resets}` : ''}`);
    md.push(`| Apify this month | | | ${usd(a.used)} of ${usd(a.max)} used, **${usd(a.left)} left**${a.resets ? ` (resets after ${a.resets})` : ''} |`);
    // Two runs a day at the recent cost per run: warn when about a day is left.
    if (a.reached && !paidSkipped) notes.push(`::warning title=Apify limit reached::${usd(a.used)} of ${usd(a.max)} used; the next runs skip the search${a.resets ? ` until ${a.resets}` : ''}.`);
    else if (a.left < 2 * Math.max(0.5, apifyPosts + apifyJobs)) notes.push(`::warning title=Apify money low::${usd(a.left)} left this month, about ${Math.max(0, Math.floor(a.left / Math.max(0.5, apifyPosts + apifyJobs)))} more runs.`);
  } else if (m.apify) lines.push(`Apify month could not be read (${m.apify.error})`);
  md.push('');

  // -- where the rows went
  if (sync) {
    const sh = sync.sheet;
    let sheetText = 'off (no SHEET_WEBAPP_URL / SHEET_SECRET)';
    if (sh?.error) { sheetText = `FAILED: ${sh.error}`; notes.push(`::error title=Google Sheet not updated::${sh.error}. Every row is in google-sheet-copy.xlsx (run-output artifact); the next sync sends what is missing.`); }
    else if (sh && sh !== 'off') {
      const parts: string[] = [];
      for (const w of sh.workbooks ?? []) {
        parts.push(`Leads +${w.newLeads}${w.leadRows ? ` (rows ${w.leadRows})` : ''}`);
        for (const [tab, x] of Object.entries<Any>(w.tabs ?? {})) parts.push(`${tab} +${x.added} (rows ${x.rows})`);
        parts.push(`Posts +${w.newPosts}${w.postRows ? ` (rows ${w.postRows})` : ''}`);
      }
      if (sh.jobs) parts.push(`Jobs +${sh.jobs.keeps}, Jobs filtered +${sh.jobs.filtered}`);
      sheetText = parts.join(' · ');
    }
    const db = sync.database;
    const dbText = db === 'off' ? 'off (no DATABASE_URL)' : db?.error ? `FAILED: ${db.error}` : `+${db.added} new, ${db.updated} updated`;
    if (db?.error) notes.push(`::error title=Database not updated::${db.error}`);
    const cp = sync.copy;
    const cpText = cp?.error ? `FAILED: ${cp.error}` : `+${cp.leads} leads, +${cp.posts} posts, +${cp.jobs} job leads, +${cp.filtered} filtered jobs`;
    if (cp?.error) notes.push(`::error title=Local copy not written::${cp.error}`);
    lines.push(`Sheet       ${sheetText}`, `Database    ${dbText}`, `Excel copy  ${cpText}`);
    md.push('### Where the rows went', '', '| | |', '|---|---|', `| Google Sheet | ${sheetText} |`, `| Database | ${dbText} |`, `| Excel copy (google-sheet-copy.xlsx) | ${cpText} |`, '');
  } else if (!paidSkipped || m.failed.includes('sync')) lines.push('Sheet       no sync result (the sync step did not finish)');

  lines.push(`Took        ${Math.round((now - m.start) / 6) / 10} min`);
  const rule = '='.repeat(30);
  return { lines: [`${rule} RUN SUMMARY ${rule}`, ...lines, '='.repeat(rule.length * 2 + 13)], markdown: md.join('\n') + '\n', annotations: notes };
}

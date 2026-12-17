// The summary at the end of a run (scripts/ops/run.sh calls it): what the run did, from the report
// its steps wrote (RUN_REPORT_FILE, src/shared/run-report.ts). Prints it, writes it as Markdown to
// GitHub's run summary page when $GITHUB_STEP_SUMMARY is set, and raises GitHub annotations for
// failures, catch-up and low Apify money. Never fails the run: a problem here is printed only.
//
//   node scripts/ops/run-summary.ts output/logs/run-report-<stamp>.json
// run.sh passes: RUN_STEPS_FILE, RUN_START, RUN_POSTS_FROM, RUN_JOBS_FROM, RUN_WINDOW_HOURS,
// RUN_JOBS, RUN_FAILED, APIFY_RUN_BUDGET_USD, APIFY_RUN_BUDGET_FILE.
import { appendFile, readFile } from 'node:fs/promises';
import { readApifyUsage } from '../../src/shared/apify-usage.ts';
import { summarize, type RunMeta } from '../../src/shared/run-summary.ts';

try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const env = process.env;
const num = (v: string | undefined, d: number) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined ? Number(v) : d);

try {
  const report = await readFile(process.argv[2] ?? '', 'utf8').then(JSON.parse).catch(() => ({}));
  const steps = (await readFile(env.RUN_STEPS_FILE ?? '', 'utf8').catch(() => ''))
    .split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 3)
    .map(([name, code, secs]) => ({ name, code: Number(code), secs: Number(secs) }));
  const budget = await readFile(env.APIFY_RUN_BUDGET_FILE ?? '', 'utf8').then(JSON.parse).catch(() => null);
  const start = num(env.RUN_START, Math.floor(Date.now() / 1000));
  const hours = num(env.RUN_WINDOW_HOURS, 12);
  const meta: RunMeta = {
    start, hours,
    postsFrom: num(env.RUN_POSTS_FROM, start - hours * 3600),
    jobsFrom: num(env.RUN_JOBS_FROM, start - hours * 3600),
    jobs: (env.RUN_JOBS ?? 'on') !== 'off',
    failed: (env.RUN_FAILED ?? '').split(/\s+/).filter(Boolean),
    steps,
    budgetUsd: num(env.APIFY_RUN_BUDGET_USD, 2),
    budgetUsed: budget && Number.isFinite(Number(budget.spent)) ? Number(budget.spent) : null,
    inr: num(env.USD_INR, 92), // Rs 92.2 on 17 Dec 2026
    apify: env.APIFY_TOKEN ? await readApifyUsage(env.APIFY_TOKEN) : null,
  };
  const s = summarize(report, meta);
  const gh = Boolean(env.GITHUB_ACTIONS);
  // GitHub folds ::group:: blocks; elsewhere they are plain headings.
  for (const line of s.lines) {
    if (gh) console.log(line);
    else if (line.startsWith('::group::')) console.log(`${line.slice(9)}:`);
    else if (line !== '::endgroup::') console.log(line);
  }
  if (gh) for (const a of s.annotations) console.log(a);
  if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, s.markdown);
} catch (e: any) {
  console.log(`run summary: could not be made (${e?.message ?? e})`);
}

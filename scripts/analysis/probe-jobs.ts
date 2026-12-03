// One-off probe: how many freelance / contract / part-time Meta ads jobs LinkedIn Jobs has.
// Saves the raw items to output/jobs-probe.json (personal data: output/ is git-ignored).
//   node scripts/analysis/probe-jobs.ts "meta ads|facebook ads" [r86400] [25]
import { writeFile } from 'node:fs/promises';
try { process.loadEnvFile('.env'); } catch { /* env vars only */ }
const [kw, tpr = 'r86400', per = '25'] = process.argv.slice(2);
// f_JT: C contract, P part-time, T temporary. f_TPR: r86400 = last 24h, r604800 = week.
const urls = kw.split('|').map((k) => `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(`"${k}"`)}&f_JT=C%2CP%2CT&f_TPR=${tpr}&sortBy=DD&geoId=${process.env.JOBS_GEO ?? "92000000"}`);
const res = await fetch('https://api.apify.com/v2/acts/curious_coder~linkedin-jobs-scraper/run-sync-get-dataset-items', {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.APIFY_TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({ urls, limitPerSource: Number(per), scrapeCompany: false }),
  signal: AbortSignal.timeout(330_000),
});
const items = await res.json();
await writeFile('output/jobs-probe.json', JSON.stringify(items, null, 1));
console.log(`status ${res.status}, items ${Array.isArray(items) ? items.length : JSON.stringify(items).slice(0, 300)}`);

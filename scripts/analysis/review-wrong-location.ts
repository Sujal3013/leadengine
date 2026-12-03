// One-off review: AI-judge the posts dropped as wrong_location (never judged, to save cost),
// drop sellers, hiring companies and recruiters, and put the rest in a Google Sheet tab.
//   node scripts/analysis/review-wrong-location.ts <workbook.xlsx>
import { ClaudeLlm } from '../../src/discovery/llm.ts';
import { classify } from '../../src/discovery/gate.ts';
import { postFromRec } from '../../src/discovery/discover.ts';
import { loadConfig } from '../../src/config.ts';
import { XlsxStore } from '../../src/storage/xlsx.ts';

process.loadEnvFile('.env');
const path = process.argv[2];
const store = new XlsxStore({ path });
const t = await store.load();
const plan = store.plan;
if (!plan) throw new Error('no plan in workbook');
const inputs = Object.fromEntries(store.savedInputs);
const phrases = String(inputs.Keywords ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const service = String(inputs.Service ?? phrases.join(', '));
const cfg = loadConfig();
const llm = new ClaudeLlm(process.env.ANTHROPIC_API_KEY!);

const posts = t.posts.filter((p) => p.verdict === 'wrong_location' && (p.text ?? '').trim());
let usd = 0, done = 0;
const out: { p: (typeof posts)[number]; g: any }[] = [];
const queue = [...posts];
await Promise.all(Array.from({ length: 6 }, async () => {
  for (let p; (p = queue.shift()); ) {
    try {
      const r = await classify(llm, postFromRec(p), service, phrases, plan.terms, cfg.discovery.gateModel, plan.negatives, plan.roles ?? [], plan.pains ?? []);
      usd += r.usd; out.push({ p, g: r.data });
    } catch (e: any) { out.push({ p, g: { author_role: 'error', reason: String(e?.message ?? e).slice(0, 120) } }); }
    if (++done % 50 === 0) console.log(`${done}/${posts.length}`);
  }
}));

const DROP = new Set(['seller', 'hiring_company', 'job_board_or_recruiter']);
const roles: Record<string, number> = {};
for (const { g } of out) roles[g.author_role] = (roles[g.author_role] ?? 0) + 1;
const keep = out.filter(({ g }) => !DROP.has(g.author_role) && !g.self_promo && g.signal !== 'hiring')
  .sort((a, b) => (b.g.buyer_score ?? 0) - (a.g.buyer_score ?? 0));
console.log(JSON.stringify({ judged: out.length, roles, kept: keep.length, usd: Number(usd.toFixed(3)) }));

const headers = ['Buyer Score', 'Who', 'Country', 'Author Name', 'Headline', 'What They Need', 'AI Reason', 'Post Text', 'Post URL', 'Posted At', 'Author URL'];
const roleName: Record<string, string> = { buyer: 'Buyer', job_seeker: 'Job seeker', other: 'Other (not buyer, not seller)', error: 'Could not judge' };
const rows = keep.map(({ p, g }) => ({
  'Buyer Score': g.buyer_score ?? '', Who: roleName[g.author_role] ?? g.author_role, Country: p.country ?? '',
  'Author Name': p.author_name, Headline: p.headline ?? '', 'What They Need': g.need ?? '', 'AI Reason': g.reason ?? '',
  'Post Text': String(p.text ?? '').slice(0, 1500), 'Post URL': p.post_url, 'Posted At': String(p.posted_at ?? '').slice(0, 10), 'Author URL': p.author_url,
}));
const { writeFile } = await import('node:fs/promises');
await writeFile('output/review-wrong-location.json', JSON.stringify(rows, null, 1));
if (process.argv.includes('--no-sheet')) process.exit(0);
const res = await fetch(process.env.SHEET_WEBAPP_URL!, {
  method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'follow',
  body: JSON.stringify({ secret: process.env.SHEET_SECRET, action: 'upsert', sheet: 'Review - Wrong Location (USA)', key: 'Post URL', headers, rows }),
});
console.log((await res.text()).slice(0, 300));
const top = keep.filter(({ g }) => g.author_role === 'buyer' || (g.buyer_score ?? 0) >= 40);
for (const { p, g } of top) console.log(['TOP', g.buyer_score, g.author_role, p.country, p.author_name, g.need, p.post_url].join(' | '));

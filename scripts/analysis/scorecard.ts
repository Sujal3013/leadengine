// Per-query scorecard (Plan A7): what each search phrase brought back, and how much of
// it was buyers. A phrase that brings no lead in two runs is a candidate to drop.
//   node scripts/analysis/scorecard.ts output/<workbook>.xlsx
import { XlsxStore } from '../../src/storage/xlsx.ts';

const t = await new XlsxStore({ path: process.argv[2] }).load();
const KEEP = new Set(['keep', 'repeat_author']);
const SELLER = new Set(['self_promo', 'pre_seller', 'pre_training']);
const JOB = new Set(['job_board', 'hiring_off', 'pre_job']);
const rows = new Map<string, { posts: number; place: number; seller: number; job: number; leads: number; hot: number; strong: number; review: number }>();
for (const p of t.posts) {
  const r = rows.get(p.query) ?? { posts: 0, place: 0, seller: 0, job: 0, leads: 0, hot: 0, strong: 0, review: 0 };
  r.posts++;
  if (p.verdict === 'excluded_location' || p.verdict === 'wrong_location') r.place++;
  if (SELLER.has(p.verdict)) r.seller++;
  if (JOB.has(p.verdict)) r.job++;
  if (KEEP.has(p.verdict)) {
    r.leads++;
    if (p.tier === 'hot') r.hot++;
    else if (p.tier === 'strong') r.strong++;
    else r.review++;
  }
  rows.set(p.query, r);
}
const sorted = [...rows].sort((a, b) => b[1].leads - a[1].leads || b[1].posts - a[1].posts);
console.log('leads hot strong review | posts excl-country seller job | query');
for (const [q, r] of sorted) {
  console.log(`${String(r.leads).padStart(5)} ${String(r.hot).padStart(3)} ${String(r.strong).padStart(6)} ${String(r.review).padStart(6)} | ${String(r.posts).padStart(5)} ${String(r.place).padStart(12)} ${String(r.seller).padStart(6)} ${String(r.job).padStart(3)} | ${q}`);
}
const v = new Map<string, number>();
for (const p of t.posts) v.set(p.verdict, (v.get(p.verdict) ?? 0) + 1);
console.log('\nverdicts: ' + [...v].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', '));

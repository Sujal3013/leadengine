// How the free word rules (intent.ts) would have treated posts already judged by the AI.
// A post the AI kept but the rules drop is a false drop: the rules must never do that.
//   node scripts/analysis/eval-prefilter.ts output/<workbook>.xlsx ...
import { prefilter } from '../../src/discovery/intent.ts';
import { XlsxStore } from '../../src/storage/xlsx.ts';

const by = new Map<string, number>();
const falseDrops: string[] = [];
let total = 0, dropped = 0;
for (const path of process.argv.slice(2)) {
  const t = await new XlsxStore({ path }).load();
  for (const p of t.posts) {
    if (!p.text?.trim()) continue;
    total++;
    const pf = prefilter(p.text);
    if (!pf) continue;
    dropped++;
    const k = `${pf.verdict} <- AI said ${p.verdict}${p.author_role ? `/${p.author_role}` : ''}`;
    by.set(k, (by.get(k) ?? 0) + 1);
    if (['keep', 'repeat_author'].includes(p.verdict) || p.author_role === 'buyer') falseDrops.push(`${p.verdict}/${p.author_role} | ${pf.reason} | ${p.text.replace(/\s+/g, ' ').slice(0, 160)}`);
  }
}
console.log(`posts ${total}, dropped by word rules ${dropped} (${Math.round((dropped / total) * 100)}%)`);
for (const [k, n] of [...by].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(4)}  ${k}`);
console.log(`\npossible false drops (AI called them buyers): ${falseDrops.length}`);
for (const f of falseDrops) console.log('  - ' + f);

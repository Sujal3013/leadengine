// Is a scheduled run due? GitHub Actions starts the workflow every hour (cron '17 * * * *'); this says
// whether the latest slot (RUN_SLOTS, IST) still has no run, so only that hour does the real work.
//
// Why (17 Dec 2026): with two cron times a day, GitHub started the 09:37 run of 16 Dec 3.5 h late, the
// 21:37 run 7 h late, and never started the one of 15 Dec 21:37. The owner had to start runs by hand.
// An hourly check that is late or dropped is caught up by the next one.
//
//   node scripts/ops/due.ts            prints "run=yes" or "run=no" (also to $GITHUB_OUTPUT) and why
// Reads output/.last-run (written by run.sh when a run starts, scheduled or by hand).
import { appendFileSync, readFileSync } from 'node:fs';

/** "09:30,21:30" in a fixed offset (IST = +330 min, no daylight saving) -> the latest slot at or before now, epoch seconds. */
export function lastSlot(now: number, slots: string, offsetMin = 330): number {
  const times = slots.split(',').map((s) => s.trim().match(/^(\d{1,2}):(\d{2})$/)).filter(Boolean).map((m) => Number(m![1]) * 60 + Number(m![2]));
  if (!times.length) throw new Error(`RUN_SLOTS must look like "09:30,21:30", got "${slots}"`);
  const local = now + offsetMin * 60;
  const dayStart = local - (((local % 86_400) + 86_400) % 86_400);
  const all = [-1, 0].flatMap((d) => times.map((t) => dayStart + d * 86_400 + t * 60 - offsetMin * 60));
  return Math.max(...all.filter((s) => s <= now));
}

/** Due when no run started since an hour before the latest slot (a run by hand just before 09:30 counts for it). */
export function isDue(now: number, lastRun: number | null, slots: string, offsetMin = 330): { due: boolean; why: string } {
  const slot = lastSlot(now, slots, offsetMin);
  const at = (s: number) => new Date((s + offsetMin * 60) * 1000).toISOString().slice(5, 16).replace('T', ' ');
  if (lastRun !== null && lastRun >= slot - 3600) return { due: false, why: `the ${at(slot)} slot already has its run (started ${at(lastRun)})` };
  return { due: true, why: `the ${at(slot)} slot has no run yet${lastRun ? ` (last run ${at(lastRun)})` : ''}` };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const now = Math.floor(Date.now() / 1000);
  let last: number | null = null;
  // State saved before 17 Dec 2026 has no .last-run yet: the posts step's own mark stands in for it.
  for (const f of ['output/.last-run', 'output/.window-posts']) {
    try { last = Number(readFileSync(f, 'utf8').trim()) || null; } catch { /* not there */ }
    if (last) break;
  }
  const r = isDue(now, last, process.env.RUN_SLOTS || '09:30,21:30', Number(process.env.RUN_SLOT_OFFSET_MIN ?? 330));
  console.log(`run=${r.due ? 'yes' : 'no'}: ${r.why}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${r.due ? 'yes' : 'no'}\n`);
}

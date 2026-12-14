// One run's facts, written by each step and read by scripts/ops/run-summary.ts at the end of the
// run (scripts/ops/run.sh sets RUN_REPORT_FILE). Owner, 14 Dec 2026: the GitHub run page must say
// what a run did and why, and the repo is public, so the report holds counts, plain reasons,
// money, phrases, and per lead only its kind, tier, country and age: never a name, a profile or
// a company. Without RUN_REPORT_FILE (runs by hand, tests) nothing is written.
import { readFile, rename, writeFile } from 'node:fs/promises';

export type Section = Record<string, unknown>;

/**
 * Adds one attempt of a step ("posts", "jobs", "sync") to the report. A retried step adds a
 * second entry: the summary adds up the money and the leads of both tries. Writing the report
 * never fails a step; a problem is printed and the run goes on.
 */
export async function addToReport(step: string, data: Section, file = process.env.RUN_REPORT_FILE): Promise<void> {
  if (!file) return;
  try {
    const all: Record<string, Section[]> = await readFile(file, 'utf8').then(JSON.parse).catch(() => ({}));
    (all[step] ??= []).push({ at: new Date().toISOString(), ...data });
    await writeFile(`${file}.tmp`, JSON.stringify(all, null, 1));
    await rename(`${file}.tmp`, file);
  } catch (e: any) {
    console.error(`run report: not written (${e?.message ?? e})`);
  }
}

/** Money per source, from spend records made at or after `since`. */
export function spendSince(spend: { at: string; source: string; usd: number }[], since: Date): Record<string, number> {
  const out: Record<string, number> = {};
  for (const s of spend) if (Date.parse(s.at) >= since.getTime()) out[s.source] = (out[s.source] ?? 0) + s.usd;
  return out;
}

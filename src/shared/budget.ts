// The Apify money one complete run may spend (the owner, 3 Dec 2026: at most $2 per run).
// A run is several processes (posts, then jobs), so the running total can live in a small JSON
// file that each step reads and adds to: APIFY_RUN_BUDGET_FILE. Without the file, each process
// keeps its own total against the same limit.
import { readFileSync, writeFileSync } from 'node:fs';

export class RunBudget {
  readonly limit: number;
  private spent: number;
  private readonly file: string | null;

  constructor(limit: number, file: string | null = null) {
    this.limit = limit;
    this.file = file;
    let spent = 0;
    if (file) {
      try { spent = Number(JSON.parse(readFileSync(file, 'utf8')).spent) || 0; } catch { /* first step of the run */ }
    }
    this.spent = spent;
    this.save();
  }

  /** APIFY_RUN_BUDGET_USD (default 2; 0 = no limit) and APIFY_RUN_BUDGET_FILE. */
  static fromEnv(env: NodeJS.ProcessEnv = process.env): RunBudget {
    const limit = Number(env.APIFY_RUN_BUDGET_USD ?? 2);
    return new RunBudget(Number.isFinite(limit) && limit > 0 ? limit : Infinity, env.APIFY_RUN_BUDGET_FILE || null);
  }

  get used(): number { return this.spent; }
  left(): number { return Math.max(0, this.limit - this.spent); }
  /** Room for a call whose worst case is `usd`, on top of what is already in flight. */
  fits(usd: number, inFlight = 0): boolean { return this.spent + inFlight + usd <= this.limit + 1e-9; }

  add(usd: number): void {
    if (usd <= 0) return;
    this.spent += usd;
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    writeFileSync(this.file, JSON.stringify({ limit: Number.isFinite(this.limit) ? this.limit : null, spent: Math.round(this.spent * 1e6) / 1e6, updated_at: new Date().toISOString() }));
  }
}

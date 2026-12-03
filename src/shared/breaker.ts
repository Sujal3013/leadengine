import type { Config } from '../config.ts';

/**
 * When a provider is down, every lead retrying it wastes time and tries. After
 * `errors` failures inside `windowMs` the provider is paused for `openMs`, and the
 * engine moves each lead on to its next source instead of waiting.
 */
export class CircuitBreaker {
  private hits = new Map<string, number[]>();
  private openUntil = new Map<string, number>();
  private cfg: Config['breaker'];

  constructor(cfg: Config['breaker']) {
    this.cfg = cfg;
  }

  isOpen(source: string, now: number): boolean {
    return (this.openUntil.get(source) ?? 0) > now;
  }

  failure(source: string, now: number): void {
    const recent = (this.hits.get(source) ?? []).filter((t) => now - t < this.cfg.windowMs);
    recent.push(now);
    this.hits.set(source, recent);
    if (recent.length >= this.cfg.errors) {
      this.openUntil.set(source, now + this.cfg.openMs);
      this.hits.set(source, []);
    }
  }

  success(source: string): void {
    this.hits.delete(source);
  }
}

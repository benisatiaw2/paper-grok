/**
 * Shared in-process budget for every Jupiter lite-api call (price + quote).
 *
 * The keyless Jupiter bucket is 30 requests/minute on a sliding 60 s window,
 * shared across Price and Swap/Quote. This budget self-limits to 24/minute
 * and reserves tokens for the real 15 s path: shadow (measurement-only)
 * calls may only spend when at least `reserve` tokens would remain, and any
 * 429 from any path pauses shadow for a full window. Real calls are never
 * blocked by shadow; they always acquire and are counted.
 */
export type JupiterBudgetOptions = {
  maxPerMinute?: number;
  reserve?: number;
  pauseAfter429Ms?: number;
  clock?: () => number;
};

export class JupiterBudget {
  private stamps: number[] = [];
  private shadowPausedUntil = 0;
  private readonly maxPerMinute: number;
  private readonly reserve: number;
  private readonly pauseAfter429Ms: number;
  private readonly clock: () => number;

  constructor(options: JupiterBudgetOptions = {}) {
    this.maxPerMinute = options.maxPerMinute ?? 24;
    this.reserve = options.reserve ?? 8;
    this.pauseAfter429Ms = options.pauseAfter429Ms ?? 60_000;
    this.clock = options.clock ?? (() => Date.now());
  }

  private prune(now: number): void {
    const cutoff = now - 60_000;
    while (this.stamps.length > 0 && this.stamps[0] <= cutoff) this.stamps.shift();
  }

  /** Real-path call (tick prices, quotes). Always allowed; counted in the window. */
  acquireReal(): void {
    const now = this.clock();
    this.prune(now);
    this.stamps.push(now);
  }

  /** Shadow call. Allowed only outside a 429 pause and with the real-path reserve intact. */
  tryAcquireShadow(): boolean {
    const now = this.clock();
    if (now < this.shadowPausedUntil) return false;
    this.prune(now);
    if (this.stamps.length + 1 > this.maxPerMinute - this.reserve) return false;
    this.stamps.push(now);
    return true;
  }

  /** Any 429, from any path, pauses shadow for one full sliding window. */
  record429(): void {
    this.shadowPausedUntil = this.clock() + this.pauseAfter429Ms;
  }

  shadowPaused(): boolean {
    return this.clock() < this.shadowPausedUntil;
  }

  usedInWindow(): number {
    this.prune(this.clock());
    return this.stamps.length;
  }
}

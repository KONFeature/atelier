/**
 * In-memory sliding-window limiter, per key. Bounds how fast one address can
 * register OAuth clients (the sweep bounds how long they live). It resets on
 * restart and is per replica: an abuse cap, not an accounting system.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    /** Keys remembered at most: the oldest are dropped past it. */
    private readonly maxKeys = 10_000,
  ) {}

  /** Count a hit; false when `key` is over the limit (the hit is not kept). */
  allow(key: string, now = Date.now()): boolean {
    const since = now - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((at) => at > since);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    // Re-insert so the Map's order is least recently used first.
    this.hits.delete(key);
    this.hits.set(key, recent);
    while (this.hits.size > this.maxKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest === undefined) break;
      this.hits.delete(oldest);
    }
    return true;
  }
}

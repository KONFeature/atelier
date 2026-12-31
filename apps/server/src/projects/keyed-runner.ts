/** Runs work one at a time per key, in parallel across keys: a slow or stuck
 * project never holds back another. */
export class KeyedRunner {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly waiting = new Map<string, Promise<void>>();

  /** Run `fn` after what already runs for `key`. */
  exclusive<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const done = (this.tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = done.then(
      () => {},
      () => {},
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return done;
  }

  /** `exclusive`, joined by callers that come before it began. */
  coalesce(key: string, fn: () => Promise<void>): Promise<void> {
    const waiting = this.waiting.get(key);
    if (waiting) return waiting;
    const run = this.exclusive(key, () => {
      this.waiting.delete(key);
      return fn();
    });
    this.waiting.set(key, run);
    return run;
  }

  get isBusy(): boolean {
    return this.tails.size > 0;
  }

  /** Resolves once nothing runs. */
  async settled(): Promise<void> {
    while (this.tails.size > 0) await Promise.all(this.tails.values());
  }
}

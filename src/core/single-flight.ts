/**
 * Single flight (query consolidation, as in Vitess's consolidator): concurrent calls with the same
 * key share one execution and its result, so N identical reads in flight cost one database call.
 *
 *   run     O(k) to hash a key of length k (Map lookup), O(1) otherwise
 *   memory  O(Q) for Q distinct keys in flight; an entry is removed when its call settles, so
 *           nothing is cached after the fact (no stale reads)
 *
 * Only use it for reads that are safe to share: the same key must mean the same query and options.
 */
export class SingleFlight<T> {
  private readonly inFlight = new Map<string, Promise<T>>();
  private shared = 0;

  /** Runs `fn`, or joins a call with the same key that is already running. */
  run(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) {
      this.shared += 1;
      return existing;
    }
    const call = (async () => {
      try {
        return await fn();
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, call);
    return call;
  }

  /** Distinct calls running now, and calls that joined one instead of running. O(1). */
  stats(): { inFlight: number; shared: number } {
    return { inFlight: this.inFlight.size, shared: this.shared };
  }
}

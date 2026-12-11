/**
 * Experiment instrumentation (opt-in, `instrument: true`): fixed-size log histograms and counters
 * that cost O(1) per sample and a fixed 64 numbers of memory, exported as plain JSON so several
 * isolates can be merged by adding buckets.
 *
 * Bucket 0 holds samples < 1 ms; bucket i ≥ 1 holds [1.25^(i-1), 1.25^i) ms. 63 buckets reach about
 * 1.25^62 ≈ 1.0e6 ms. Workers clocks advance only across I/O, so a sample measures I/O-separated
 * wall time, not CPU time.
 */
export const TRACE_BUCKETS = 64;
const LOG_G = Math.log(1.25);

export class TraceHistogram {
  readonly buckets: number[] = new Array<number>(TRACE_BUCKETS).fill(0);
  count = 0;
  sum = 0;
  max = 0;

  /** O(1). Negative samples (clock skew between isolates) are clamped to 0 and counted. */
  record(ms: number): void {
    const v = ms > 0 ? ms : 0;
    const i = v < 1 ? 0 : Math.min(TRACE_BUCKETS - 1, Math.floor(Math.log(v) / LOG_G) + 1);
    this.buckets[i] = (this.buckets[i] as number) + 1;
    this.count += 1;
    this.sum += v;
    if (v > this.max) this.max = v;
  }

  toJSON(): { buckets: number[]; count: number; sum: number; max: number } {
    return { buckets: [...this.buckets], count: this.count, sum: this.sum, max: this.max };
  }
}

/** Adds `by` to `map[key]`. O(1). */
export function bump(map: Record<string, number>, key: string | number, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

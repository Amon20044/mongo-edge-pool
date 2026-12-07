/**
 * A streaming latency histogram with logarithmic buckets and exponential decay.
 *
 * Bucket i covers [min·g^i, min·g^(i+1)) for growth g, so the relative error of any quantile is at
 * most g − 1 (5% by default) whatever the range. Old samples fade: every `halfLife` samples, all
 * counts are halved, so the estimate follows the recent past without storing samples.
 *
 *   record    O(1)                 (one logarithm; the halving is O(B) every `halfLife` samples)
 *   quantile  O(B)                 B = number of buckets, about 300 for 0.05 ms … 120 s at g = 1.05
 *   memory    O(B), independent of the number of samples
 */
export interface LatencyHistogramOptions {
  /** Smallest latency tracked separately, in ms. Smaller values share the first bucket. Default 0.05. */
  minMs?: number | undefined;
  /** Largest latency tracked separately, in ms. Larger values share the last bucket. Default 120000. */
  maxMs?: number | undefined;
  /** Bucket growth factor; the relative error bound is growth − 1. Default 1.05. */
  growth?: number | undefined;
  /** Samples after which every count is halved. Default 2000. */
  halfLife?: number | undefined;
}

export class LatencyHistogram {
  private readonly counts: Float64Array;
  private readonly minMs: number;
  private readonly logGrowth: number;
  private readonly halfLife: number;
  private total = 0;
  private sinceDecay = 0;

  constructor({ minMs = 0.05, maxMs = 120_000, growth = 1.05, halfLife = 2000 }: LatencyHistogramOptions = {}) {
    if (!(minMs > 0 && maxMs > minMs && growth > 1 && halfLife >= 1)) throw new RangeError('need 0 < minMs < maxMs, growth > 1, halfLife >= 1');
    this.minMs = minMs;
    this.logGrowth = Math.log(growth);
    this.halfLife = halfLife;
    this.counts = new Float64Array(Math.ceil(Math.log(maxMs / minMs) / this.logGrowth) + 1);
  }

  /** Weighted number of samples currently held (decayed). O(1). */
  get count(): number {
    return this.total;
  }

  /** Records one latency in ms. O(1) amortized. Non-finite or negative values are ignored. */
  record(ms: number): void {
    if (!(ms >= 0) || !Number.isFinite(ms)) return;
    const last = this.counts.length - 1;
    const i = ms <= this.minMs ? 0 : Math.min(last, Math.floor(Math.log(ms / this.minMs) / this.logGrowth));
    this.counts[i] = (this.counts[i] as number) + 1;
    this.total += 1;
    this.sinceDecay += 1;
    if (this.sinceDecay >= this.halfLife) this.decay();
  }

  /**
   * The q-quantile (0…1) in ms, or `fallback` when nothing was recorded. Returns the upper edge of
   * the bucket that holds it, so it never under-estimates by more than one bucket. O(B).
   */
  quantile(q: number, fallback = 0): number {
    if (this.total <= 0) return fallback;
    const target = Math.min(1, Math.max(0, q)) * this.total;
    let seen = 0;
    for (let i = 0; i < this.counts.length; i += 1) {
      seen += this.counts[i] as number;
      if (seen >= target && (this.counts[i] as number) > 0) return this.minMs * Math.exp((i + 1) * this.logGrowth);
    }
    return this.minMs * Math.exp(this.counts.length * this.logGrowth);
  }

  /** Forgets every sample. O(B). */
  reset(): void {
    this.counts.fill(0);
    this.total = 0;
    this.sinceDecay = 0;
  }

  private decay(): void {
    for (let i = 0; i < this.counts.length; i += 1) this.counts[i] = (this.counts[i] as number) / 2;
    this.total /= 2;
    this.sinceDecay = 0;
  }
}

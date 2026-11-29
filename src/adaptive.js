'use strict';

/**
 * Adaptive concurrency: finds how many operations the database serves well at once, from what it
 * observes, and moves the admission limit there (AIMD with a latency signal).
 *
 * - Every operation reports its latency and whether it failed with an overload-type error (a
 *   timeout, a pool checkout timeout, a throttling or "too many connections" error).
 * - Per window (`windowMs` or `minSamples`), the controller compares the window's latency (p90)
 *   with a slowly moving baseline (the best recent latency, decaying upward so it can follow a
 *   database that got slower for good):
 *     overload errors, or p90 > baseline * tolerance  → decrease: limit * backoff (multiplicative)
 *     healthy and the limit was actually used         → increase: limit + step (additive)
 *     otherwise                                        → hold
 * - After a decrease it waits `cooldownMs` before it may increase again (hysteresis), and the limit
 *   always stays within [min, max]. It never grows while traffic is too low to have tested it.
 *
 * Memory is O(samples per window); each sample is O(1) and each window O(n log n) for the p90.
 */

class AdaptiveLimit {
  constructor({ initial = 8, min = 1, max = 64, step = 1, backoff = 0.7, tolerance = 2, windowMs = 1000, minSamples = 20, cooldownMs = 5000, baselineDecay = 0.02, onChange = null, now = () => Date.now() } = {}) {
    if (!(min >= 1 && max >= min)) throw new Error('need 1 <= min <= max');
    Object.assign(this, { min, max, step, backoff, tolerance, windowMs, minSamples, cooldownMs, baselineDecay, onChange, now });
    this.limit = Math.min(max, Math.max(min, initial));
    this.samples = [];
    this.overloads = 0;
    this.peakInFlight = 0;
    this.windowStart = now();
    this.baseline = null;
    this.lastDecrease = -Infinity;
  }

  /** Reports one finished operation. `inFlight` is how many were running when it started. */
  observe({ latencyMs, overloaded = false, inFlight = 0 }) {
    if (Number.isFinite(latencyMs) && latencyMs >= 0) this.samples.push(latencyMs);
    if (overloaded) this.overloads += 1;
    if (inFlight > this.peakInFlight) this.peakInFlight = inFlight;
    const t = this.now();
    if (this.samples.length >= this.minSamples || (t - this.windowStart >= this.windowMs && this.samples.length)) this.evaluate(t);
    return this.limit;
  }

  evaluate(t) {
    const sorted = this.samples.slice().sort((a, b) => a - b);
    const p90 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
    const best = sorted[0];
    // The baseline follows the best latency down at once, and up slowly.
    this.baseline = this.baseline == null ? best : Math.min(best, this.baseline * (1 + this.baselineDecay));
    const before = this.limit;
    if (this.overloads > 0 || p90 > this.baseline * this.tolerance) {
      this.limit = Math.max(this.min, Math.floor(this.limit * this.backoff));
      this.lastDecrease = t;
    } else if (t - this.lastDecrease >= this.cooldownMs && this.peakInFlight >= this.limit * 0.8) {
      this.limit = Math.min(this.max, this.limit + this.step);
    }
    this.samples = [];
    this.overloads = 0;
    this.peakInFlight = 0;
    this.windowStart = t;
    if (this.limit !== before && this.onChange) this.onChange(this.limit, { p90, baseline: this.baseline });
  }
}

/** Errors that mean "the database (or the way to it) is saturated", as opposed to a bad request. */
function isOverloadError(error) {
  if (!error) return false;
  const name = String(error.name || '');
  const code = Number(error.code);
  const labels = typeof error.hasErrorLabel === 'function' ? ['RetryableWriteError', 'TransientTransactionError'].filter((l) => error.hasErrorLabel(l)) : [];
  return (
    name === 'MongoWaitQueueTimeoutError' || // pool checkout timed out
    name === 'MongoServerSelectionError' ||
    name === 'MongoNetworkTimeoutError' ||
    name === 'OverloadError' ||
    code === 50 || // MaxTimeMSExpired
    code === 462 || // ingress request rate limit (Atlas Flex / shared tiers)
    code === 91 || // shutdown in progress
    code === 189 || // primary stepped down
    /too many connections|rate limit|throttl/i.test(String(error.message || '')) ||
    labels.includes('RetryableWriteError')
  );
}

module.exports = { AdaptiveLimit, isOverloadError };

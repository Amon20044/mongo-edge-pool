/**
 * Adaptive concurrency: finds how many operations the database serves well at once, from what it
 * observes, and moves the admission limit there (AIMD with a latency signal).
 *
 * - Every operation reports its latency and whether it failed with an overload-type error (a
 *   timeout, a pool checkout timeout, a throttling or "too many connections" error).
 * - Per window (`windowMs` or `minSamples`), the controller compares the window's latency (p90)
 *   with a slowly moving baseline (the best recent latency, decaying upward so it can follow a
 *   database that got slower for good):
 *     overload errors, or p90 > baseline × tolerance + slackMs → decrease: limit * backoff (multiplicative)
 *     healthy and the limit was actually used         → increase: limit + step (additive)
 *     otherwise                                        → hold
 * - After a decrease it waits `cooldownMs` before it may increase again (hysteresis), and the limit
 *   always stays within [min, max]. It never grows while traffic is too low to have tested it.
 * - A decrease on latency alone happens at most once per `windowMs` and is a test: if the next
 *   unhealthy window at least `windowMs` later does not have a p90 at least 10% lower, the latency was not caused by this executor's concurrency (its own CPU, the network, a
 *   database that is slower or throttling for everyone). The decrease is undone and the limit holds
 *   for two cooldowns, neither cut nor grown on latency; overload errors still decrease it. Without this, a single-threaded object
 *   whose latency rose from its own CPU work cut its limit to 1 and served a third of its capacity at
 *   a second's latency (bench/playground, one object, database 2 ms away: 320/s at p95 1 s instead of
 *   1,000/s at p95 18 ms).
 * - Elastic mode (`burst`, `shrink`): a healthy window in which work waited for a slot grows the limit
 *   multiplicatively (× (1 + burst)), like slow start, so a busy executor reaches the connections it
 *   needs in a few windows instead of one step a window. A healthy window that used less than half
 *   the limit shrinks it (× shrink, never below 1.5 × what it used), so idle connections go back to
 *   the shared budget. `wanted()` is the limit it would take if its ceiling allowed: what a lease asks
 *   for. `capAt()` moves the ceiling (a lease) within [min, hardMax], and a larger lease is used at
 *   once while work is waiting.
 *
 * Complexity: observe() is amortized O(1); each window costs expected O(n) for its n samples: the
 * p90 by quickselect, not a sort (which would be O(n log n)), and the minimum in one pass. Memory O(n).
 */

import { quantile } from '../core/select.js';

export interface AdaptiveLimitOptions {
  /** Starting limit. Default 8. */
  initial?: number | undefined;
  /**
   * Elastic growth goes straight to the measured demand (in flight + waiting) under pressure, up to
   * `demandCeiling`; past it, ×(1 + burst) per window as before. Default true.
   */
  growToDemand?: boolean | undefined;
  /** Highest limit one jump to demand may reach (an executor's fair share of a shared budget). Default: max. */
  demandCeiling?: number | undefined;
  /** Lowest limit. Default 1. */
  min?: number | undefined;
  /** Highest limit. Default 64. */
  max?: number | undefined;
  /** Additive increase per healthy window. Default 1. */
  step?: number | undefined;
  /** Multiplicative decrease factor. Default 0.7. */
  backoff?: number | undefined;
  /** Elastic growth: a healthy window with work waiting multiplies the limit by 1 + burst. Default 0 (additive only). */
  burst?: number | undefined;
  /** Elastic release: a healthy window that used under half the limit multiplies it by this. Default 1 (never shrinks). */
  shrink?: number | undefined;
  /** Elastic release never shrinks the limit below this (backoff on overload still may, down to min). Default min. */
  floor?: number | undefined;
  /** p90 may reach baseline × tolerance before it counts as overload. Default 2. */
  tolerance?: number | undefined;
  /** And baseline × tolerance + slackMs: differences of a few ms are timer and network noise. Default 5. */
  slackMs?: number | undefined;
  /** Window length, in ms. Default 1000. */
  windowMs?: number | undefined;
  /** A window also closes after this many samples. Default 20. */
  minSamples?: number | undefined;
  /** No increase for this long after a decrease, in ms. Default 5000. */
  cooldownMs?: number | undefined;
  /** How fast the baseline may drift upward per window. Default 0.02. */
  baselineDecay?: number | undefined;
  /** Called when the limit changes. */
  onChange?: ((limit: number, info: { p90: number; baseline: number }) => void) | null | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export interface AdaptiveSample {
  latencyMs: number;
  /** The operation failed because the database (or the way to it) was saturated. */
  overloaded?: boolean | undefined;
  /** Operations running when it started. */
  inFlight?: number | undefined;
  /** Operations waiting for a slot when it finished. */
  waiting?: number | undefined;
}

export class AdaptiveLimit {
  /** The current limit. */
  limit: number;
  min: number;
  /** The highest limit now; a lease moves it within [min, hardMax]. */
  max: number;
  /** The highest limit any lease may allow (the executor's own ceiling, such as maxPoolSize). */
  readonly hardMax: number;
  private readonly step: number;
  private readonly backoff: number;
  private readonly burst: number;
  private readonly shrink: number;
  private readonly floor: number;
  private readonly growToDemand: boolean;
  private readonly demandCeiling: number;
  /** The last window had work waiting while the limit was full and latency was healthy. */
  private pressure = false;
  private peakWaiting = 0;
  /** In flight plus waiting at the last window's peak, when it was under pressure: the demand to grow to. */
  private demand = 0;
  private readonly tolerance: number;
  private readonly slackMs: number;
  private readonly windowMs: number;
  private readonly minSamples: number;
  private readonly cooldownMs: number;
  private readonly baselineDecay: number;
  private readonly onChange: AdaptiveLimitOptions['onChange'];
  private readonly now: () => number;
  private samples: number[] = [];
  private overloads = 0;
  private peakInFlight = 0;
  private windowStart: number;
  private baseline: number | null = null;
  private lastDecrease = -Infinity;
  /** The last decrease made on latency alone, until a later window shows whether it helped. */
  private probe: { limitBefore: number; p90: number } | null = null;
  /** Latency is ignored until then and the limit holds (a decrease did not bring it down); overload errors still count. */
  private latencyMutedUntil = -Infinity;

  constructor({ initial = 8, min = 1, max = 64, step = 1, backoff = 0.7, burst = 0, shrink = 1, floor, tolerance = 2, slackMs = 5, windowMs = 1000, minSamples = 20, cooldownMs = 5000, baselineDecay = 0.02, growToDemand = true, demandCeiling = Infinity, onChange = null, now = () => Date.now() }: AdaptiveLimitOptions = {}) {
    this.growToDemand = growToDemand;
    this.demandCeiling = Math.max(1, demandCeiling);
    if (!(min >= 1 && max >= min)) throw new Error('need 1 <= min <= max');
    this.min = min;
    this.max = max;
    this.hardMax = max;
    this.step = step;
    this.backoff = backoff;
    this.burst = Math.max(0, burst);
    this.shrink = Math.min(1, Math.max(0.1, shrink));
    this.floor = Math.min(max, Math.max(min, Math.floor(floor ?? min)));
    this.tolerance = tolerance;
    this.slackMs = Math.max(0, slackMs);
    this.windowMs = windowMs;
    this.minSamples = minSamples;
    this.cooldownMs = cooldownMs;
    this.baselineDecay = baselineDecay;
    this.onChange = onChange;
    this.now = now;
    this.limit = Math.min(max, Math.max(min, initial));
    this.windowStart = now();
  }

  /**
   * Moves the ceiling to `max` within [min, hardMax] (a lease). A lower ceiling lowers the limit with
   * it; a higher one is used at once if work was waiting, otherwise the limit grows into it. O(1).
   */
  capAt(max: number): void {
    const before = this.max;
    this.max = Math.min(this.hardMax, Math.max(this.min, Math.floor(max)));
    if (this.limit > this.max) this.limit = this.max;
    else if (this.max > before && this.pressure) this.limit = Math.min(this.max, this.wanted());
  }

  /**
   * Starts over at `limit` (within [min, max]) with no pressure, for example after the executor's
   * connection closed: the next burst grows from there again. Keeps the baseline. O(1).
   */
  reset(limit: number): void {
    this.limit = Math.min(this.max, Math.max(this.min, Math.floor(limit)));
    this.pressure = false;
    this.demand = 0;
    this.samples = [];
    this.overloads = 0;
    this.peakInFlight = 0;
    this.peakWaiting = 0;
    this.probe = null;
    this.latencyMutedUntil = -Infinity;
    this.windowStart = this.now();
  }

  /** The limit this executor would use if its ceiling allowed: more than the limit while work waits. O(1). */
  wanted(): number {
    if (!this.pressure) return this.limit;
    return Math.min(this.hardMax, Math.max(this.limit + this.step, Math.ceil(this.limit * (1 + Math.max(this.burst, 0.25))), this.demand));
  }

  /** Reports one finished operation and returns the current limit. Amortized O(1). */
  observe({ latencyMs, overloaded = false, inFlight = 0, waiting = 0 }: AdaptiveSample): number {
    if (Number.isFinite(latencyMs) && latencyMs >= 0) this.samples.push(latencyMs);
    if (overloaded) this.overloads += 1;
    if (inFlight > this.peakInFlight) this.peakInFlight = inFlight;
    if (waiting > this.peakWaiting) this.peakWaiting = waiting;
    const t = this.now();
    if (this.samples.length >= this.minSamples || (t - this.windowStart >= this.windowMs && this.samples.length)) this.evaluate(t);
    return this.limit;
  }

  private evaluate(t: number): void {
    // The window's samples are discarded below, so quickselect may reorder them in place.
    let best = Infinity;
    for (const x of this.samples) if (x < best) best = x;
    if (best === Infinity) best = 0; // an empty window (minSamples 0): nothing to learn from
    const p90 = this.samples.length ? quantile(this.samples, 0.9) : 0;
    // The baseline follows the best latency down at once, and up slowly.
    const baseline = this.baseline == null ? best : Math.min(best, this.baseline * (1 + this.baselineDecay));
    this.baseline = baseline;
    const before = this.limit;
    const muted = t < this.latencyMutedUntil;
    const latencyHigh = p90 > baseline * this.tolerance + this.slackMs;
    const healthy = !(this.overloads > 0 || (latencyHigh && !muted));
    // During a mute the limit holds: it does not grow either. A throttled database (Atlas M0, Flex)
    // mixes fast windows between its cooldowns, and growing on those while the slow ones cannot cut
    // ratcheted the limit up (bench/playground, M0: p99 3.6 s → 8 s, cooldowns ×4).
    const canGrow = healthy && !muted && !latencyHigh;
    const full = this.peakInFlight >= this.limit * 0.8;
    this.pressure = canGrow && full && this.peakWaiting > 0;
    // Little's law: what ran plus what waited is the concurrency the work needs now.
    this.demand = this.pressure && this.growToDemand ? Math.min(this.demandCeiling, this.peakInFlight + this.peakWaiting) : 0;
    if (!healthy && this.overloads > 0) {
      // Overload errors: the database (or the way to it) is saturated. Cut at once, every time.
      this.limit = Math.max(this.min, Math.floor(this.limit * this.backoff));
      this.lastDecrease = t;
      this.probe = null;
    } else if (!healthy && t - this.lastDecrease < this.windowMs) {
      // Latency alone, too soon after the last decrease to see its effect: hold. Small windows close
      // every few ms under load, and cutting on each cascaded the limit to min in under 200 ms.
    } else if (!healthy && this.probe && p90 >= this.probe.p90 * 0.9) {
      // The last decrease did not bring latency down: it is not ours to fix (the executor's own CPU,
      // the network, a database that is slower or throttling for everyone). Undo it and hold: no cut
      // and no growth on latency for two cooldowns, so the limit cannot spiral down to min.
      this.limit = Math.min(this.max, Math.max(this.limit, this.probe.limitBefore));
      this.latencyMutedUntil = t + 2 * this.cooldownMs;
      this.probe = null;
      this.pressure = false;
      this.demand = 0;
    } else if (!healthy) {
      // Latency alone: a decrease that the next judgement (at least windowMs later) tests.
      this.probe = { limitBefore: this.limit, p90 };
      this.limit = Math.max(this.min, Math.floor(this.limit * this.backoff));
      this.lastDecrease = t;
    } else if (canGrow && t - this.lastDecrease >= this.cooldownMs && full) {
      // Elastic: grow straight to the measured demand (never past the ceiling: lease, refusal hold),
      // not ×(1 + burst) per window, which left a cold burst queueing for seconds (playground, v3 §0.4).
      const grown = this.burst > 0 && this.peakWaiting > 0 ? Math.max(Math.ceil(this.limit * (1 + this.burst)), this.demand) : this.limit + this.step;
      this.limit = Math.min(this.max, Math.max(this.limit + this.step, grown));
    } else if (canGrow && this.shrink < 1 && this.peakInFlight < this.limit * 0.5) {
      this.limit = Math.min(this.limit, Math.max(this.floor, Math.ceil(this.peakInFlight * 1.5), Math.floor(this.limit * this.shrink)));
    }
    // A healthy window after the test period: the decrease helped (one noisy fast window sooner does not count).
    if (healthy && t - this.lastDecrease >= this.windowMs) this.probe = null;
    this.samples = [];
    this.overloads = 0;
    this.peakInFlight = 0;
    this.peakWaiting = 0;
    this.windowStart = t;
    if (this.limit !== before && this.onChange) this.onChange(this.limit, { p90, baseline });
  }
}

/**
 * Connection-level failures: the node refused or dropped a socket (its connection limit, a pool
 * cleared after such a refusal). They say nothing about how fast MongoDB answers, so their latency
 * must not feed the latency signal; the executor caps its sockets instead. O(message length).
 */
export function isConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: unknown; message?: unknown };
  const name = String(e.name ?? '');
  if (name === 'MongoNetworkTimeoutError') return false; // a slow answer: that is latency
  return name === 'MongoNetworkError' || name === 'MongoPoolClearedError' || /ECONNRESET|ECONNREFUSED|EPIPE|connection pool .*cleared/i.test(String(e.message ?? ''));
}

/** Errors that mean "the database (or the way to it) is saturated", as opposed to a bad request. O(message length). */
export function isOverloadError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { name?: unknown; code?: unknown; message?: unknown; hasErrorLabel?: (label: string) => boolean };
  const name = String(e.name ?? '');
  const code = Number(e.code);
  const retryable = typeof e.hasErrorLabel === 'function' && e.hasErrorLabel('RetryableWriteError');
  return (
    name === 'MongoWaitQueueTimeoutError' || // pool checkout timed out
    name === 'MongoServerSelectionError' ||
    name === 'MongoNetworkTimeoutError' ||
    name === 'OverloadError' ||
    code === 50 || // MaxTimeMSExpired
    code === 462 || // ingress request rate limit (Atlas Flex / shared tiers)
    code === 91 || // shutdown in progress
    code === 189 || // primary stepped down
    /too many connections|rate limit|throttl/i.test(String(e.message ?? '')) ||
    retryable
  );
}

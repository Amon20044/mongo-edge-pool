/**
 * The gate in front of one MongoDB client: rate budget, then priority admission, with the limit
 * adapted to what the database actually serves.
 *
 *   run(lane, fn)
 *     1. ops budget   TokenBuckets.take(lane): over the lane's share and no spare → OverloadError (429)
 *                     with Retry-After, before anything is queued.
 *     2. admission    PriorityAdmission.acquire(lane): waits in a bounded queue for a slot (admin
 *                     lane first and with reserved slots).
 *     3. fn()         the database work; its latency and overload errors feed AdaptiveLimit, which
 *                     moves the admission limit (AIMD).
 *
 * One gate per MongoClient (per pool object). Its limit should not exceed the client's
 * maxPoolSize: queueing in the gate (bounded, prioritized, observable) is better than queueing in the
 * driver's pool (unbounded, FIFO, invisible).
 *
 * Complexity: O(L) per operation for L lanes (4 by default), plus amortized O(1) for the limit.
 */

import { PriorityAdmission, OverloadError, DEFAULT_LANES, type Lane, type AcquireOptions, type PriorityAdmissionStats } from './admission.js';
import { AdaptiveLimit, isOverloadError, type AdaptiveLimitOptions } from './adaptive.js';
import { TokenBuckets, type TokenBucketsStats } from './bucket.js';

export interface GateOptions {
  /** Lanes, most important first. Default {@link DEFAULT_LANES}. */
  lanes?: readonly Lane[] | undefined;
  /**
   * A fixed limit (a number), or the adaptive controller's options. Keep the maximum at or below the
   * client's maxPoolSize.
   */
  limit?: number | Omit<AdaptiveLimitOptions, 'now' | 'onChange'> | undefined;
  /** An operations-per-second budget for this client, shared by the lanes by weight. */
  opsPerSec?: number | null | undefined;
  /** Refuse new waiters at once while a standing queue exists (CoDel-style), in ms. Default null (off). */
  targetDelayMs?: number | null | undefined;
  /** Window for `targetDelayMs`, in ms. Default 100. */
  delayIntervalMs?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
  /** Called when the adaptive limit changes. */
  onLimit?: ((limit: number, info: { p90: number; baseline: number }) => void) | null | undefined;
}

export interface GateStats {
  limit: number;
  admission: PriorityAdmissionStats;
  ops: TokenBucketsStats | null;
}

export class Gate {
  readonly admission: PriorityAdmission;
  readonly adaptive: AdaptiveLimit;
  readonly buckets: TokenBuckets | null;
  private readonly now: () => number;

  constructor({ lanes = DEFAULT_LANES, limit = {}, opsPerSec = null, targetDelayMs = null, delayIntervalMs = 100, now = () => Date.now(), onLimit = null }: GateOptions = {}) {
    const adaptiveOptions = typeof limit === 'number' ? { initial: limit, min: limit, max: limit } : limit;
    this.now = now;
    this.adaptive = new AdaptiveLimit({
      now,
      ...adaptiveOptions,
      onChange: (n, info) => {
        this.admission.setLimit(n);
        onLimit?.(n, info);
      },
    });
    this.admission = new PriorityAdmission({ limit: this.adaptive.limit, lanes, targetDelayMs, delayIntervalMs, now });
    this.buckets = opsPerSec ? new TokenBuckets({ ratePerSec: opsPerSec, lanes: lanes.map((l) => ({ name: l.name, weight: l.weight })), now }) : null;
  }

  /**
   * Runs one database operation in `lane`. Rejects with {@link OverloadError} when the lane is over
   * its operations budget, its queue is full, or the wait ran out.
   */
  async run<R>(lane: string, fn: () => Promise<R>, { cost = 1, signal = null, timeoutMs = null, patient = false }: AcquireOptions = {}): Promise<R> {
    if (this.buckets) {
      const t = this.buckets.take(lane, cost);
      if (!t.ok) throw new OverloadError(`lane ${lane}: over its operations budget`, { lane, retryAfterMs: Math.max(1000, t.waitMs), reason: 'rate' });
    }
    const release = await this.admission.acquire(lane, { cost, signal, timeoutMs, patient });
    // Fullness as this lane sees it: slots held back for idle more important lanes (the admin
    // reserve) are not usable by it, so they count as taken. Otherwise user-only traffic on a
    // small limit would never look full, and the limit could never grow.
    const inFlight = this.admission.inFlight + this.admission.reservedFrom(lane);
    const started = this.now();
    try {
      const out = await fn();
      this.adaptive.observe({ latencyMs: this.now() - started, inFlight, waiting: this.admission.waiting });
      return out;
    } catch (error) {
      this.adaptive.observe({ latencyMs: this.now() - started, inFlight, waiting: this.admission.waiting, overloaded: isOverloadError(error) });
      throw error;
    } finally {
      release();
    }
  }

  /** Starts the adaptive limit over at `limit` within its current ceiling, and applies it. O(1). */
  reset(limit: number): void {
    this.adaptive.reset(limit);
    this.admission.setLimit(this.adaptive.limit);
  }

  /**
   * Sets the gate's ceiling to `limit` permits (a lease), within the adaptive controller's
   * [min, hardMax]: a smaller lease lowers the current limit with it, so a later adaptive step can
   * never take the gate above the lease; a larger one is used at once while work waits. O(1) plus
   * starting any waiters that now fit.
   */
  capAt(limit: number): void {
    const n = Math.max(1, Math.floor(limit));
    this.adaptive.capAt(n);
    // A fixed-limit gate (min = max) cannot move its adaptive limit, but a lease still binds.
    this.admission.setLimit(Math.min(this.adaptive.limit, n));
  }

  stats(): GateStats {
    return { limit: this.admission.limit, admission: this.admission.stats(), ops: this.buckets?.stats() ?? null };
  }
}

/**
 * Priority admission: a bounded number of database operations in flight, shared by lanes of
 * different priority, with capacity reserved for the important ones and no starvation of the rest.
 *
 * - limit       operations allowed in flight at once (it can be moved at run time, for example by
 *               an AdaptiveLimit). Each operation has a cost (default 1).
 * - lanes       ordered, most important first. Each lane has a weight (its share when lanes compete)
 *               and an optional `reserve`: capacity only that lane (or a more important one) may use,
 *               so a flood of background work can never take the last slots an admin needs.
 * - queues      a request that cannot start waits in its lane's queue, which is bounded (`maxQueue`)
 *               and time-limited (`maxWaitMs`). Past either, it is refused at once with an
 *               OverloadError carrying retryAfterMs, so callers can answer 429 + Retry-After instead
 *               of piling up promises (bounded memory: at most sum(maxQueue) waiters).
 * - fairness    when capacity frees, lanes are served by deficit round robin (DRR) over their
 *               weights, after strict priority for lanes marked `strict` (for example admin). A
 *               request that has waited longer than `ageAfterMs` is served first in its turn
 *               (priority aging), so a low lane always progresses.
 *
 * - delay      optional (`targetDelayMs`): a CoDel-style monitor watches how long requests wait.
 *               While a standing queue exists (even the shortest wait of a whole interval was over
 *               the target), a request that would have to queue is refused at once with reason
 *               'queue delay', so a router can send it to another object instead of letting it wait.
 *
 * Complexity, for L lanes and W waiting requests:
 *   acquire   O(L)            (the reserve check scans the more important lanes)
 *   enqueue   amortized O(1)  (a FIFO with a moving head, compacted when half empty)
 *   release   O(L) per waiter started
 *   memory    O(L + W), and W <= sum(maxQueue)
 */

/** One priority class of work. Lanes are listed most important first. */
export interface Lane {
  name: string;
  /** Share of capacity when lanes compete (deficit round robin). */
  weight: number;
  /** Capacity only this lane (or a more important one) may use. Default 0. */
  reserve?: number | undefined;
  /** Served before every non-strict lane whenever it can start. Default false. */
  strict?: boolean | undefined;
  /** Longest queue before new requests are refused at once. Default 1000. */
  maxQueue?: number | undefined;
  /** Longest wait in the queue before a request is refused, in ms. Default 5000. */
  maxWaitMs?: number | undefined;
}

import { Fifo } from '../core/fifo.js';
import { SojournMonitor } from '../core/sojourn.js';

/** Why admission refused a request. */
export type OverloadReason = 'queue full' | 'wait timeout' | 'queue delay' | 'rate' | (string & {});

/**
 * Thrown (as a rejection) when a request cannot be admitted. Map it to `429` with
 * `Retry-After: Math.ceil(retryAfterMs / 1000)`.
 */
export class OverloadError extends Error {
  override readonly name: 'OverloadError' = 'OverloadError';
  readonly lane: string;
  readonly retryAfterMs: number;
  readonly reason: OverloadReason;
  readonly status: 429 = 429;

  constructor(message: string, { lane, retryAfterMs, reason }: { lane: string; retryAfterMs: number; reason: OverloadReason }) {
    super(message);
    this.lane = lane;
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
  }
}

/** Four lanes: admin (strict, 2 reserved slots), user, batch and background. */
export const DEFAULT_LANES: readonly Lane[] = Object.freeze([
  { name: 'admin', weight: 8, reserve: 2, strict: true, maxQueue: 200, maxWaitMs: 10000 },
  { name: 'user', weight: 6, reserve: 0, maxQueue: 1000, maxWaitMs: 5000 },
  { name: 'batch', weight: 3, reserve: 0, maxQueue: 100, maxWaitMs: 30000 },
  { name: 'background', weight: 1, reserve: 0, maxQueue: 100, maxWaitMs: 60000 },
]);

/** Releases a slot. Call it exactly once; extra calls are ignored. */
export type Release = () => void;

export interface AcquireOptions {
  /** Slots this operation takes. Default 1. */
  cost?: number | undefined;
  /** Aborting it removes the waiter and rejects with the signal's reason. */
  signal?: AbortSignal | null | undefined;
  /** A shorter wait than the lane's `maxWaitMs`. */
  timeoutMs?: number | null | undefined;
  /**
   * Wait in the queue even while a standing queue exists (skip the CoDel refusal). For callers that
   * already know every alternative is full; the deadline (`timeoutMs`) still bounds the wait.
   */
  patient?: boolean | undefined;
}

class Waiter {
  timer: ReturnType<typeof setTimeout> | null = null;
  done = false;
  readonly cost: number;
  readonly resolve: (release: Release) => void;
  readonly reject: (error: unknown) => void;
  readonly at: number;

  constructor(cost: number, resolve: (release: Release) => void, reject: (error: unknown) => void, at: number) {
    this.cost = cost;
    this.resolve = resolve;
    this.reject = reject;
    this.at = at;
  }
}

interface LaneStats {
  admitted: number;
  queued: number;
  rejected: number;
  timedOut: number;
  waitMsTotal: number;
}

interface LaneState {
  name: string;
  rank: number;
  weight: number;
  reserve: number;
  strict: boolean;
  maxQueue: number;
  maxWaitMs: number;
  queue: Fifo<Waiter>;
  deficit: number;
  visited: boolean;
  inFlight: number;
  stats: LaneStats;
}

export interface PriorityAdmissionOptions {
  /** Operations in flight at once. */
  limit: number;
  /** Lane definitions, most important first. Default {@link DEFAULT_LANES}. */
  lanes?: readonly Lane[] | undefined;
  /** A waiter older than this is served first in its turn (priority aging), in ms. Default 2000. */
  ageAfterMs?: number | undefined;
  /**
   * Refuse new waiters at once while a standing queue exists: even the shortest wait of the last
   * `delayIntervalMs` exceeded this many ms. Default null (off).
   */
  targetDelayMs?: number | null | undefined;
  /** Window for `targetDelayMs`, in ms. Default 100. */
  delayIntervalMs?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export interface PriorityAdmissionStats {
  limit: number;
  inFlight: number;
  /** Smoothed time requests waited before starting, in ms. */
  queueDelayMs: number;
  lanes: Record<string, LaneStats & { inFlight: number; waiting: number }>;
}

export class PriorityAdmission {
  /** Operations allowed in flight now. Change it with {@link setLimit}. */
  limit: number;
  /** Operations in flight now. */
  inFlight = 0;
  private readonly now: () => number;
  private readonly ageAfterMs: number;
  private readonly lanes: LaneState[];
  private readonly byName: Map<string, LaneState>;
  private readonly delay: SojournMonitor;
  private readonly refuseOnDelay: boolean;
  private cursor = 0;

  constructor({ limit, lanes = DEFAULT_LANES, ageAfterMs = 2000, targetDelayMs = null, delayIntervalMs = 100, now = () => Date.now() }: PriorityAdmissionOptions) {
    if (!(limit > 0)) throw new Error('limit must be positive');
    this.limit = limit;
    this.now = now;
    this.ageAfterMs = ageAfterMs;
    this.lanes = lanes.map((l, i) => ({
      name: l.name,
      rank: i,
      weight: Math.max(1, Number(l.weight) || 1),
      reserve: Math.max(0, Number(l.reserve) || 0),
      strict: Boolean(l.strict),
      maxQueue: Math.max(0, Number(l.maxQueue ?? 1000)),
      maxWaitMs: Math.max(0, Number(l.maxWaitMs ?? 5000)),
      queue: new Fifo<Waiter>(),
      deficit: 0,
      visited: false,
      inFlight: 0,
      stats: { admitted: 0, queued: 0, rejected: 0, timedOut: 0, waitMsTotal: 0 },
    }));
    this.byName = new Map(this.lanes.map((l) => [l.name, l]));
    this.refuseOnDelay = targetDelayMs != null;
    this.delay = new SojournMonitor({ targetMs: targetDelayMs ?? 10, intervalMs: delayIntervalMs, now });
  }

  /** Requests waiting for a slot now, across lanes. O(L). */
  get waiting(): number {
    let n = 0;
    for (const l of this.lanes) n += l.queue.length;
    return n;
  }

  /** Smoothed time requests waited before starting, in ms. O(1). */
  get queueDelayMs(): number {
    return this.delay.delayMs;
  }

  /**
   * Capacity a lane may use: the limit minus what is reserved for more important lanes. O(L).
   *
   * Reserves never take the last slot: a lane below them can always use at least one, so a small
   * limit (for example a lease of 2 permits with the admin lane reserving 2) slows the lower lanes
   * down instead of starving them. Strict priority still serves the reserving lane first.
   */
  private usable(lane: LaneState): number {
    let reservedAbove = 0;
    for (const l of this.lanes) {
      if (l.rank >= lane.rank) break;
      // Reserve held back only where the more important lane is not already using it.
      reservedAbove += Math.max(0, l.reserve - l.inFlight);
    }
    return this.limit - Math.min(reservedAbove, this.limit - 1);
  }

  /** Slots held back from `lane` for more important lanes that are not using them now. O(L). */
  reservedFrom(name: string): number {
    return this.limit - this.usable(this.lane(name));
  }

  private canStart(lane: LaneState, cost: number): boolean {
    return this.inFlight + cost <= this.usable(lane);
  }

  private lane(name: string): LaneState {
    const lane = this.byName.get(name);
    if (!lane) throw new Error(`unknown lane ${name}`);
    return lane;
  }

  /**
   * Waits for capacity in `laneName`. Resolves to a release function (call it exactly once when the
   * operation ends). Rejects with OverloadError when the lane's queue is full or the wait ran out,
   * or with the signal's reason when aborted.
   */
  acquire(laneName: string, { cost = 1, signal = null, timeoutMs = null, patient = false }: AcquireOptions = {}): Promise<Release> {
    const lane = this.lane(laneName);
    const c = Math.max(1, Math.min(cost, this.limit));
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    // Nobody of this lane waits before it, and there is room: start now.
    lane.queue.dropWhile((w) => w.done);
    if (!lane.queue.length && this.canStart(lane, c)) return Promise.resolve(this.start(lane, c, 0));
    if (this.refuseOnDelay && !patient && this.delay.overloaded()) {
      lane.stats.rejected += 1;
      return Promise.reject(new OverloadError(`lane ${lane.name}: a standing queue has formed`, { lane: lane.name, retryAfterMs: this.retryAfter(lane), reason: 'queue delay' }));
    }
    if (lane.queue.length >= lane.maxQueue) {
      lane.stats.rejected += 1;
      return Promise.reject(new OverloadError(`lane ${lane.name} is full`, { lane: lane.name, retryAfterMs: this.retryAfter(lane), reason: 'queue full' }));
    }
    return new Promise<Release>((resolve, reject) => {
      const w = new Waiter(c, resolve, reject, this.now());
      const wait = Math.min(lane.maxWaitMs, timeoutMs ?? Infinity);
      if (Number.isFinite(wait)) {
        // Not unref'd: a caller is awaiting this promise, so the timer is pending work and must keep
        // a Node.js process alive until the request is granted or refused.
        w.timer = setTimeout(() => {
          if (w.done) return;
          w.done = true;
          lane.stats.timedOut += 1;
          reject(new OverloadError(`lane ${lane.name}: waited ${wait} ms`, { lane: lane.name, retryAfterMs: this.retryAfter(lane), reason: 'wait timeout' }));
        }, wait);
      }
      signal?.addEventListener(
        'abort',
        () => {
          if (w.done) return;
          w.done = true;
          if (w.timer) clearTimeout(w.timer);
          reject(signal.reason ?? new Error('aborted'));
        },
        { once: true }
      );
      lane.queue.push(w);
      lane.stats.queued += 1;
    });
  }

  /** Runs fn with capacity held, releasing it however fn ends. */
  async run<R>(laneName: string, fn: () => Promise<R>, options?: AcquireOptions): Promise<R> {
    const release = await this.acquire(laneName, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private start(lane: LaneState, cost: number, waitedMs: number): Release {
    this.inFlight += cost;
    lane.inFlight += cost;
    lane.stats.admitted += 1;
    lane.stats.waitMsTotal += waitedMs;
    this.delay.record(waitedMs);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= cost;
      lane.inFlight -= cost;
      this.pump();
    };
  }

  /** Changes the limit (an adaptive controller calls this); waiters start if room appeared. */
  setLimit(limit: number): void {
    if (!(limit > 0)) return;
    this.limit = limit;
    this.pump();
  }

  /**
   * Starts waiters while there is room: strict lanes first in priority order, then deficit round
   * robin over the weights; an aged waiter is preferred within the round.
   */
  private pump(): void {
    for (;;) {
      const next = this.pick();
      if (!next) return;
      const { lane, waiter } = next;
      lane.queue.shift();
      waiter.done = true;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(this.start(lane, waiter.cost, this.now() - waiter.at));
    }
  }

  private pick(): { lane: LaneState; waiter: Waiter } | null {
    for (const lane of this.lanes) lane.queue.dropWhile((w) => w.done);
    // Strict lanes (admin): served first whenever they can start.
    for (const lane of this.lanes) {
      const w = lane.queue.peek();
      if (!lane.strict || !w) continue;
      if (this.canStart(lane, w.cost)) return { lane, waiter: w };
    }
    // Aged waiters: the oldest one that can start goes next (no lane starves).
    const now = this.now();
    let aged: { lane: LaneState; waiter: Waiter } | null = null;
    for (const lane of this.lanes) {
      const w = lane.queue.peek();
      if (!w) continue;
      if (now - w.at >= this.ageAfterMs && this.canStart(lane, w.cost) && (!aged || w.at < aged.waiter.at)) aged = { lane, waiter: w };
    }
    if (aged) return aged;
    // Deficit round robin over the weights: when the pointer reaches a lane it adds the lane's weight
    // to its deficit once, serves it while the deficit covers the next request, then moves on.
    // Nothing can start while every slot is taken: the round-robin state stays as it is.
    if (this.inFlight >= this.limit) return null;
    const n = this.lanes.length;
    for (let k = 0; k < 2 * n; k += 1) {
      const idx = this.cursor % n;
      const lane = this.lanes[idx] as LaneState;
      const w = lane.queue.peek();
      if (!w) {
        lane.deficit = 0;
        lane.visited = false;
        this.cursor = (idx + 1) % n;
        continue;
      }
      if (!this.canStart(lane, w.cost)) {
        // Blocked by a reserve or a larger cost: keep its turn, try the next lane for now.
        this.cursor = (idx + 1) % n;
        continue;
      }
      if (!lane.visited) {
        lane.deficit += lane.weight;
        lane.visited = true;
      }
      if (lane.deficit >= w.cost) {
        lane.deficit -= w.cost;
        return { lane, waiter: w };
      }
      lane.visited = false;
      this.cursor = (idx + 1) % n;
    }
    return null;
  }

  /** A hint for Retry-After: how long the queue ahead takes at the current pace (at least 1 s). O(1). */
  private retryAfter(lane: LaneState): number {
    const avgWait = lane.stats.admitted ? lane.stats.waitMsTotal / lane.stats.admitted : 0;
    return Math.max(1000, Math.round(avgWait * 2 + 250 * Math.ceil(lane.queue.length / Math.max(1, this.limit))));
  }

  /** In flight, waiting, admitted, queued, refused and timed out, per lane. O(L). */
  stats(): PriorityAdmissionStats {
    return {
      limit: this.limit,
      inFlight: this.inFlight,
      queueDelayMs: this.delay.delayMs,
      lanes: Object.fromEntries(this.lanes.map((l) => [l.name, { inFlight: l.inFlight, waiting: l.queue.length, ...l.stats }])),
    };
  }
}

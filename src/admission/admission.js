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
 * - fairness    when capacity frees, lanes are served by deficit round robin over their weights,
 *               after strict priority for lanes marked `strict` (for example admin). A request that
 *               has waited longer than `ageAfterMs` is served first in its turn (priority aging), so
 *               a low lane always progresses.
 *
 * Every operation is O(lanes) on admission and release; memory is O(waiters).
 */

class OverloadError extends Error {
  constructor(message, { lane, retryAfterMs, reason }) {
    super(message);
    this.name = 'OverloadError';
    this.lane = lane;
    this.retryAfterMs = retryAfterMs;
    this.reason = reason;
    this.status = 429;
  }
}

const DEFAULT_LANES = Object.freeze([
  { name: 'admin', weight: 8, reserve: 2, strict: true, maxQueue: 200, maxWaitMs: 10000 },
  { name: 'user', weight: 6, reserve: 0, maxQueue: 1000, maxWaitMs: 5000 },
  { name: 'batch', weight: 3, reserve: 0, maxQueue: 100, maxWaitMs: 30000 },
  { name: 'background', weight: 1, reserve: 0, maxQueue: 100, maxWaitMs: 60000 },
]);

class Waiter {
  constructor(cost, resolve, reject, at) {
    this.cost = cost;
    this.resolve = resolve;
    this.reject = reject;
    this.at = at;
    this.timer = null;
    this.done = false;
  }
}

/** A FIFO queue with O(1) push/shift (an array with a moving head, compacted when half empty). */
class Fifo {
  constructor() {
    this.items = [];
    this.head = 0;
  }
  get length() {
    return this.items.length - this.head;
  }
  push(x) {
    this.items.push(x);
  }
  peek() {
    return this.items[this.head];
  }
  shift() {
    const x = this.items[this.head];
    this.items[this.head] = undefined;
    this.head += 1;
    if (this.head > 64 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return x;
  }
  /** Drops settled waiters at the head (timed out or aborted). */
  trim() {
    while (this.length && this.peek().done) this.shift();
  }
}

class PriorityAdmission {
  /**
   * @param {object} options
   * @param {number} options.limit                  operations in flight at once
   * @param {Array}  [options.lanes]                lane definitions, most important first
   * @param {number} [options.ageAfterMs=2000]      a waiter older than this is served first in its turn
   * @param {() => number} [options.now]            clock (tests)
   */
  constructor({ limit, lanes = DEFAULT_LANES, ageAfterMs = 2000, now = () => Date.now() } = {}) {
    if (!(limit > 0)) throw new Error('limit must be positive');
    this.limit = limit;
    this.now = now;
    this.ageAfterMs = ageAfterMs;
    this.inFlight = 0;
    this.lanes = lanes.map((l, i) => ({
      name: l.name,
      rank: i,
      weight: Math.max(1, Number(l.weight) || 1),
      reserve: Math.max(0, Number(l.reserve) || 0),
      strict: Boolean(l.strict),
      maxQueue: Math.max(0, Number(l.maxQueue ?? 1000)),
      maxWaitMs: Math.max(0, Number(l.maxWaitMs ?? 5000)),
      queue: new Fifo(),
      deficit: 0,
      visited: false,
      inFlight: 0,
      stats: { admitted: 0, queued: 0, rejected: 0, timedOut: 0, waitMsTotal: 0 },
    }));
    this.byName = new Map(this.lanes.map((l) => [l.name, l]));
    this.cursor = 0;
  }

  /** Capacity a lane may use: the limit minus what is reserved for more important lanes. */
  usable(lane) {
    let reservedAbove = 0;
    for (const l of this.lanes) {
      if (l.rank >= lane.rank) break;
      // Reserve held back only where the more important lane is not already using it.
      reservedAbove += Math.max(0, l.reserve - l.inFlight);
    }
    return this.limit - reservedAbove;
  }

  canStart(lane, cost) {
    return this.inFlight + cost <= this.usable(lane);
  }

  lane(name) {
    const lane = this.byName.get(name);
    if (!lane) throw new Error(`unknown lane ${name}`);
    return lane;
  }

  /**
   * Waits for capacity in `laneName`. Resolves to a release function (call it exactly once when the
   * operation ends). Rejects with OverloadError when the lane's queue is full or the wait ran out,
   * or with the signal's reason when aborted.
   */
  acquire(laneName, { cost = 1, signal = null, timeoutMs = null } = {}) {
    const lane = this.lane(laneName);
    const c = Math.max(1, Math.min(cost, this.limit));
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('aborted'));
    // Nobody of this lane waits before it, and there is room: start now.
    lane.queue.trim();
    if (!lane.queue.length && this.canStart(lane, c)) return Promise.resolve(this.start(lane, c, 0));
    if (lane.queue.length >= lane.maxQueue) {
      lane.stats.rejected += 1;
      return Promise.reject(new OverloadError(`lane ${lane.name} is full`, { lane: lane.name, retryAfterMs: this.retryAfter(lane), reason: 'queue full' }));
    }
    return new Promise((resolve, reject) => {
      const w = new Waiter(c, resolve, reject, this.now());
      const wait = Math.min(lane.maxWaitMs, timeoutMs ?? Infinity);
      if (Number.isFinite(wait)) {
        w.timer = setTimeout(() => {
          if (w.done) return;
          w.done = true;
          lane.stats.timedOut += 1;
          reject(new OverloadError(`lane ${lane.name}: waited ${wait} ms`, { lane: lane.name, retryAfterMs: this.retryAfter(lane), reason: 'wait timeout' }));
        }, wait);
        // Not unref'd: a caller is awaiting this promise, so the timer is pending work and must keep
        // a Node.js process alive until the request is granted or refused.
      }
      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            if (w.done) return;
            w.done = true;
            clearTimeout(w.timer);
            reject(signal.reason || new Error('aborted'));
          },
          { once: true }
        );
      }
      lane.queue.push(w);
      lane.stats.queued += 1;
    });
  }

  /** Runs fn with capacity held, releasing it however fn ends. */
  async run(laneName, fn, options) {
    const release = await this.acquire(laneName, options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  start(lane, cost, waitedMs) {
    this.inFlight += cost;
    lane.inFlight += cost;
    lane.stats.admitted += 1;
    lane.stats.waitMsTotal += waitedMs;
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
  setLimit(limit) {
    if (!(limit > 0)) return;
    this.limit = limit;
    this.pump();
  }

  /**
   * Starts waiters while there is room: strict lanes first in priority order, then deficit round
   * robin over the weights; an aged waiter is preferred within the round.
   */
  pump() {
    for (;;) {
      const next = this.pick();
      if (!next) return;
      const { lane, waiter } = next;
      lane.queue.shift();
      waiter.done = true;
      clearTimeout(waiter.timer);
      waiter.resolve(this.start(lane, waiter.cost, this.now() - waiter.at));
    }
  }

  pick() {
    for (const lane of this.lanes) lane.queue.trim();
    // Strict lanes (admin): served first whenever they can start.
    for (const lane of this.lanes) {
      if (!lane.strict || !lane.queue.length) continue;
      if (this.canStart(lane, lane.queue.peek().cost)) return { lane, waiter: lane.queue.peek() };
    }
    // Aged waiters: the oldest one that can start goes next (no lane starves).
    const now = this.now();
    let aged = null;
    for (const lane of this.lanes) {
      if (!lane.queue.length) continue;
      const w = lane.queue.peek();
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
      const lane = this.lanes[idx];
      const w = lane.queue.length ? lane.queue.peek() : null;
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

  /** A hint for Retry-After: how long the queue ahead takes at the current pace (at least 1 s). */
  retryAfter(lane) {
    const avgWait = lane.stats.admitted ? lane.stats.waitMsTotal / lane.stats.admitted : 0;
    return Math.max(1000, Math.round(avgWait * 2 + 250 * Math.ceil(lane.queue.length / Math.max(1, this.limit))));
  }

  stats() {
    return {
      limit: this.limit,
      inFlight: this.inFlight,
      lanes: Object.fromEntries(this.lanes.map((l) => [l.name, { inFlight: l.inFlight, waiting: l.queue.length, ...l.stats }])),
    };
  }
}

export { PriorityAdmission, OverloadError, DEFAULT_LANES };

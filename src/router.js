'use strict';

/**
 * Routing work to a small, fixed set of database executors (Durable Objects that each own one
 * MongoDB client), so connections stay bounded however many Workers scale out:
 *
 * - Rendezvous (highest random weight) hashing: a key always goes to the same healthy executor, and
 *   when one is marked down only its keys move (to their next choice). O(executors) per lookup,
 *   no ring to keep.
 * - Unkeyed work uses the "power of two choices": two random healthy executors, the less loaded one
 *   wins. Near-optimal balance with O(1) state per executor.
 * - A circuit breaker per executor: after `failureThreshold` consecutive failures it opens for
 *   `openMs`, then lets one trial request through (half open); a success closes it.
 */

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A 32-bit mix of two hashes (so each executor ranks keys independently). */
function mix(a, b) {
  let h = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

class CircuitBreaker {
  constructor({ failureThreshold = 5, openMs = 10000, now = () => Date.now() } = {}) {
    Object.assign(this, { failureThreshold, openMs, now });
    this.failures = 0;
    this.openedAt = null;
    this.trial = false;
  }
  get state() {
    if (this.openedAt == null) return 'closed';
    return this.now() - this.openedAt >= this.openMs ? 'half-open' : 'open';
  }
  /** May a request go through now? In half-open, exactly one trial at a time. */
  allow() {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'half-open' && !this.trial) {
      this.trial = true;
      return true;
    }
    return false;
  }
  success() {
    this.failures = 0;
    this.openedAt = null;
    this.trial = false;
  }
  failure() {
    this.failures += 1;
    this.trial = false;
    if (this.state === 'half-open' || this.failures >= this.failureThreshold) this.openedAt = this.now();
  }
}

class ExecutorRouter {
  /** @param {{ executors: string[], breaker?: object, random?: () => number, now?: () => number }} options */
  constructor({ executors, breaker = {}, random = Math.random, now = () => Date.now() }) {
    if (!executors?.length) throw new Error('at least one executor');
    this.random = random;
    this.executors = executors.map((id) => ({ id, seed: fnv1a(String(id)), load: 0, breaker: new CircuitBreaker({ ...breaker, now }) }));
  }

  healthy() {
    return this.executors.filter((e) => e.breaker.state !== 'open');
  }

  /** The executor for a key (same key, same executor, while it is healthy). */
  forKey(key) {
    const kh = fnv1a(String(key));
    let best = null;
    let bestScore = -1;
    for (const e of this.executors) {
      if (e.breaker.state === 'open') continue;
      const score = mix(kh, e.seed);
      if (score > bestScore) {
        best = e;
        bestScore = score;
      }
    }
    return (best || this.executors[kh % this.executors.length]).id;
  }

  /** The executor for unkeyed work: the less loaded of two random healthy ones. */
  pick() {
    const pool = this.healthy();
    const list = pool.length ? pool : this.executors;
    if (list.length === 1) return list[0].id;
    const a = list[Math.floor(this.random() * list.length)];
    let b = list[Math.floor(this.random() * list.length)];
    if (b === a) b = list[(list.indexOf(a) + 1) % list.length];
    return (a.load <= b.load ? a : b).id;
  }

  get(id) {
    const e = this.executors.find((x) => x.id === id);
    if (!e) throw new Error(`unknown executor ${id}`);
    return e;
  }

  /** Runs fn(executorId) against the chosen executor, tracking its load and health. */
  async run(fn, { key = null } = {}) {
    const id = key == null ? this.pick() : this.forKey(key);
    const e = this.get(id);
    if (!e.breaker.allow()) {
      const err = new Error(`executor ${id} is unavailable (circuit open)`);
      err.name = 'ExecutorUnavailable';
      throw err;
    }
    e.load += 1;
    try {
      const out = await fn(id);
      e.breaker.success();
      return out;
    } catch (error) {
      e.breaker.failure();
      throw error;
    } finally {
      e.load -= 1;
    }
  }
}

module.exports = { ExecutorRouter, CircuitBreaker, fnv1a };

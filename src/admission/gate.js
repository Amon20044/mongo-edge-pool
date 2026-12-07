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
 */

import { PriorityAdmission, OverloadError, DEFAULT_LANES } from './admission.js';
import { AdaptiveLimit, isOverloadError } from './adaptive.js';
import { TokenBuckets } from './bucket.js';

class Gate {
  constructor({ lanes = DEFAULT_LANES, limit = {}, opsPerSec = null, now = () => Date.now(), onLimit = null } = {}) {
    const adaptive = typeof limit === 'number' ? { initial: limit, min: limit, max: limit } : limit;
    this.now = now;
    this.adaptive = new AdaptiveLimit({ now, ...adaptive, onChange: (n, info) => this.admission.setLimit(n) || onLimit?.(n, info) });
    this.admission = new PriorityAdmission({ limit: this.adaptive.limit, lanes, now });
    this.buckets = opsPerSec ? new TokenBuckets({ ratePerSec: opsPerSec, lanes: lanes.map((l) => ({ name: l.name, weight: l.weight })), now }) : null;
  }

  async run(lane, fn, { cost = 1, signal = null, timeoutMs = null } = {}) {
    if (this.buckets) {
      const t = this.buckets.take(lane, cost);
      if (!t.ok) throw new OverloadError(`lane ${lane}: over its operations budget`, { lane, retryAfterMs: Math.max(1000, t.waitMs), reason: 'rate' });
    }
    const release = await this.admission.acquire(lane, { cost, signal, timeoutMs });
    const inFlight = this.admission.inFlight;
    const started = this.now();
    try {
      const out = await fn();
      this.adaptive.observe({ latencyMs: this.now() - started, inFlight });
      return out;
    } catch (error) {
      this.adaptive.observe({ latencyMs: this.now() - started, inFlight, overloaded: isOverloadError(error) });
      throw error;
    } finally {
      release();
    }
  }

  stats() {
    return { limit: this.admission.limit, admission: this.admission.stats(), ops: this.buckets?.stats() ?? null };
  }
}

export { Gate };

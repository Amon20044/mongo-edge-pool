'use strict';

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
 * One gate per MongoClient (per executor Durable Object). Its limit should not exceed the client's
 * maxPoolSize: queueing in the gate (bounded, prioritized, observable) is better than queueing in the
 * driver's pool (unbounded, FIFO, invisible).
 */

const { PriorityAdmission, OverloadError, DEFAULT_LANES } = require('./admission');
const { AdaptiveLimit, isOverloadError } = require('./adaptive');
const { TokenBuckets } = require('./bucket');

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

/**
 * MongoDB driver options for a client owned by one Durable Object (Cloudflare guidance: reuse one
 * client per object, keep pools small). The gate's limit should match maxPoolSize.
 */
function edgeClientOptions({ maxPoolSize = 4, appName = 'edge', idleMs = 20000, waitMs = 5000 } = {}) {
  return {
    appName,
    maxPoolSize,
    minPoolSize: 0, // no idle sockets kept: an idle object can be evicted, and nothing bills while idle
    maxIdleTimeMS: idleMs,
    maxConnecting: Math.min(2, maxPoolSize), // Workers allow a few connections opening at once
    waitQueueTimeoutMS: waitMs,
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: 30000,
    retryWrites: true,
    retryReads: true,
  };
}

module.exports = { Gate, edgeClientOptions };

'use strict';

/**
 * Hierarchical admission: one coordinator holds the global budget (connections or operations in
 * flight across every executor) and grants it to executors in leased blocks, so a database
 * operation never needs a network hop to the coordinator. An executor spends its block locally and
 * asks again only when it runs low.
 *
 * - grant(executor, want)  gives up to `want` permits (never more than what is free, never more than
 *                          `maxBlock`), valid for `ttlMs`. Returns { granted, expiresAt, epoch }.
 * - renew / release        an executor renews what it uses and returns what it does not.
 * - expiry                 a lease that was not renewed in time is reclaimed (its executor died or was
 *                          evicted), so the total granted can never stay above the budget for longer
 *                          than one TTL: sum(granted) <= budget at all times.
 * - epoch                  every grant has a new epoch; a renewal of an older epoch (a stale executor)
 *                          is refused, so an executor that lost its lease cannot keep spending it.
 *
 * O(executors) memory and per call. Deterministic: tests pass `now`.
 */
class LeaseTable {
  constructor({ budget, ttlMs = 30000, maxBlock = Infinity, now = () => Date.now() }) {
    if (!(budget > 0)) throw new Error('budget must be positive');
    Object.assign(this, { budget, ttlMs, maxBlock, now });
    this.leases = new Map(); // executor → { permits, expiresAt, epoch }
    this.epoch = 0;
  }

  reclaim() {
    const t = this.now();
    for (const [id, l] of this.leases) if (l.expiresAt <= t) this.leases.delete(id);
  }

  granted() {
    this.reclaim();
    let n = 0;
    for (const l of this.leases.values()) n += l.permits;
    return n;
  }

  free() {
    return Math.max(0, this.budget - this.granted());
  }

  /** Grants up to `want` permits to an executor (replacing its previous lease). */
  grant(executor, want) {
    this.reclaim();
    const current = this.leases.get(executor);
    const othersHold = this.granted() - (current?.permits || 0);
    const permits = Math.max(0, Math.min(Math.floor(want), this.maxBlock, this.budget - othersHold));
    this.epoch += 1;
    const lease = { permits, expiresAt: this.now() + this.ttlMs, epoch: this.epoch };
    if (permits > 0) this.leases.set(executor, lease);
    else this.leases.delete(executor);
    return { granted: permits, expiresAt: lease.expiresAt, epoch: lease.epoch };
  }

  /** Extends a live lease of the same epoch; false if it expired or was replaced (ask again). */
  renew(executor, epoch) {
    this.reclaim();
    const l = this.leases.get(executor);
    if (!l || l.epoch !== epoch) return false;
    l.expiresAt = this.now() + this.ttlMs;
    return true;
  }

  release(executor, epoch) {
    const l = this.leases.get(executor);
    if (l && l.epoch === epoch) this.leases.delete(executor);
  }

  /** Changes the budget (for example after a plan change). Leases above it run out within one TTL. */
  setBudget(budget) {
    if (budget > 0) this.budget = budget;
  }

  stats() {
    this.reclaim();
    return { budget: this.budget, granted: this.granted(), leases: Object.fromEntries([...this.leases].map(([k, l]) => [k, { permits: l.permits, expiresInMs: l.expiresAt - this.now() }])) };
  }
}

module.exports = { LeaseTable };

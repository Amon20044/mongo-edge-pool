'use strict';

/**
 * Cloudflare Workers adapter.
 *
 * Topology (Hyperdrive does not support MongoDB, so this is the equivalent built from Durable
 * Objects):
 *
 *   Worker request ──► executor Durable Object (one of N, ExecutorRouter.forKey / pick)
 *                         └─ one MongoClient (edgeClientOptions) + one Gate (lanes, adaptive limit)
 *                         └─ its limit is a lease from ──► coordinator Durable Object (LeaseTable)
 *
 * - N executors bound the database connections at N × maxPoolSize, whatever the Worker traffic.
 * - Each executor's in-flight limit is leased from the coordinator, so the sum over executors never
 *   exceeds the global budget (for example a share of the cluster's connection or ops limit).
 * - The admin lane is strict and has reserved slots in every executor's gate.
 *
 * `createLeaseCoordinator()` returns the coordinator Durable Object class; `LeaseClient` is what an
 * executor uses to hold its lease. Both keep O(executors) state.
 */

const { LeaseTable } = require('./leases');

/**
 * The coordinator Durable Object class. Leases are kept in its storage, so a restart (deploy,
 * eviction) keeps honoring the leases already granted until they expire.
 *
 *   export const DbCoordinator = createLeaseCoordinator({ budget: 40, ttlMs: 30000, maxBlock: 8 });
 */
function createLeaseCoordinator({ budget, ttlMs = 30000, maxBlock = Infinity } = {}) {
  return class LeaseCoordinator {
    constructor(state, env) {
      this.state = state;
      this.env = env;
      this.table = null;
    }

    async load() {
      if (this.table) return this.table;
      const configured = Number(this.env?.DB_GLOBAL_BUDGET) || budget;
      this.table = new LeaseTable({ budget: configured, ttlMs, maxBlock });
      const saved = (await this.state.storage.get('leases')) || null;
      if (saved) {
        this.table.epoch = saved.epoch || 0;
        for (const [id, l] of Object.entries(saved.leases || {})) this.table.leases.set(id, l);
      }
      return this.table;
    }

    async save() {
      await this.state.storage.put('leases', { epoch: this.table.epoch, leases: Object.fromEntries(this.table.leases) });
    }

    async grant(executor, want) {
      const t = await this.load();
      const out = t.grant(String(executor), Number(want) || 0);
      await this.save();
      return out;
    }

    async renew(executor, epoch) {
      const t = await this.load();
      const ok = t.renew(String(executor), Number(epoch));
      if (ok) await this.save();
      return ok;
    }

    async release(executor, epoch) {
      const t = await this.load();
      t.release(String(executor), Number(epoch));
      await this.save();
      return true;
    }

    async stats() {
      return (await this.load()).stats();
    }

    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/stats')) return Response.json(await this.stats());
      return new Response('not found', { status: 404 });
    }
  };
}

/**
 * Holds an executor's lease and keeps its gate's limit equal to it. Call `ensure()` before work (it
 * renews or re-grants when the lease is near its end; cheap otherwise).
 *
 *   const lease = new LeaseClient({ coordinator: env.DB_COORDINATOR.get(id), executor: 'exec-1', want: 8, gate });
 *   await lease.ensure();
 */
class LeaseClient {
  constructor({ coordinator, executor, want, gate, renewBeforeMs = 10000, now = () => Date.now() }) {
    Object.assign(this, { coordinator, executor, want, gate, renewBeforeMs, now });
    this.lease = null;
    this.pending = null;
  }

  async ensure() {
    const t = this.now();
    if (this.lease && this.lease.expiresAt - t > this.renewBeforeMs) return this.lease;
    if (!this.pending) {
      this.pending = (async () => {
        try {
          if (this.lease && (await this.coordinator.renew(this.executor, this.lease.epoch))) {
            this.lease = { ...this.lease, expiresAt: this.now() + (this.lease.ttlMs || 30000) };
          } else {
            const g = await this.coordinator.grant(this.executor, this.want);
            this.lease = { ...g, ttlMs: g.expiresAt - this.now() };
            // At least one slot so the admin lane always progresses; the coordinator's budget is a
            // ceiling on the sum, and one slot per executor is part of sizing it.
            this.gate?.admission.setLimit(Math.max(1, g.granted));
            this.gate?.adaptive && (this.gate.adaptive.max = Math.max(1, g.granted));
          }
        } finally {
          this.pending = null;
        }
        return this.lease;
      })();
    }
    return this.pending;
  }

  async close() {
    if (this.lease) await this.coordinator.release(this.executor, this.lease.epoch);
    this.lease = null;
  }
}

module.exports = { createLeaseCoordinator, LeaseClient };

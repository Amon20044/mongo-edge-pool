/**
 * A global budget over every pool object, leased from one coordinator Durable Object.
 *
 *   pool object ─ Gate (its in-flight limit = its lease) ─► coordinator Durable Object (LeaseTable)
 *
 * The sum of the leases never exceeds the budget (for example a share of the cluster's connection or
 * operations limit). A dead object's lease is reclaimed after its TTL; a stale object's renewal is
 * refused by epoch. `createLeaseCoordinator()` returns the coordinator class; `LeaseClient` is what a
 * pool object uses to hold its lease. Both keep O(objects) state, and a database operation never
 * waits on the coordinator: a pool object talks to it about once per TTL.
 */

import { LeaseTable, type Grant, type Lease, type LeaseTableStats } from './leases.js';
import type { Gate } from './gate.js';

/** The parts of Durable Object storage the coordinator uses. `ctx.storage` fits it. */
export interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

/** The coordinator's RPC surface, as seen through a Durable Object stub. */
export interface LeaseCoordinatorStub {
  grant(executor: string, want: number): Promise<Grant>;
  renew(executor: string, epoch: number): Promise<boolean>;
  release(executor: string, epoch: number): Promise<boolean>;
}

export interface LeaseCoordinator extends LeaseCoordinatorStub {
  stats(): Promise<LeaseTableStats>;
  fetch(request: Request): Promise<Response>;
}

/** A Durable Object base class, such as `DurableObject` from `cloudflare:workers`. */
export type DurableObjectBase = abstract new (ctx: never, env: never) => object;

export interface LeaseCoordinatorOptions {
  /** Permits shared by every pool object. The `DB_GLOBAL_BUDGET` variable overrides it. */
  budget: number;
  /** Lease length, in ms. Default 30000. */
  ttlMs?: number | undefined;
  /** Most permits one pool object may hold. Default unlimited. */
  maxBlock?: number | undefined;
  /**
   * Pass `DurableObject` from `cloudflare:workers`. Cloudflare only allows RPC calls (which
   * {@link LeaseClient} makes) on classes that extend it. MEP does not import it itself, so it stays
   * usable in Node.js tests.
   */
  base?: DurableObjectBase | undefined;
}

interface SavedLeases {
  epoch?: number;
  leases?: Record<string, Lease>;
}

/**
 * Returns the coordinator Durable Object class. Leases are kept in its storage, so a restart
 * (deploy, eviction) keeps honoring the leases already granted until they expire.
 *
 * ```ts
 * import { DurableObject } from 'cloudflare:workers';
 * export const DbCoordinator = createLeaseCoordinator({ base: DurableObject, budget: 40, ttlMs: 30000, maxBlock: 8 });
 * ```
 */
export function createLeaseCoordinator({ budget, ttlMs = 30000, maxBlock = Infinity, base }: LeaseCoordinatorOptions): new (ctx: { storage: StorageLike }, env: Record<string, unknown>) => LeaseCoordinator {
  const Base = (base ?? class {}) as new (ctx: unknown, env: unknown) => object;

  return class LeaseCoordinatorObject extends Base implements LeaseCoordinator {
    private readonly store: StorageLike;
    private readonly vars: Record<string, unknown>;
    private table: LeaseTable | null = null;

    constructor(ctx: { storage: StorageLike }, env: Record<string, unknown>) {
      super(ctx, env);
      this.store = ctx.storage;
      this.vars = env ?? {};
    }

    private async load(): Promise<LeaseTable> {
      if (this.table) return this.table;
      const configured = Number(this.vars['DB_GLOBAL_BUDGET']) || budget;
      const table = new LeaseTable({ budget: configured, ttlMs, maxBlock });
      const saved = await this.store.get<SavedLeases>('leases');
      if (saved) {
        for (const [id, l] of Object.entries(saved.leases ?? {})) table.restore(id, l);
        table.epoch = Math.max(table.epoch, saved.epoch ?? 0);
      }
      this.table = table;
      return table;
    }

    private async save(table: LeaseTable): Promise<void> {
      await this.store.put<SavedLeases>('leases', { epoch: table.epoch, leases: Object.fromEntries(table.leases) });
    }

    async grant(executor: string, want: number): Promise<Grant> {
      const t = await this.load();
      const out = t.grant(String(executor), Number(want) || 0);
      await this.save(t);
      return out;
    }

    async renew(executor: string, epoch: number): Promise<boolean> {
      const t = await this.load();
      const ok = t.renew(String(executor), Number(epoch));
      if (ok) await this.save(t);
      return ok;
    }

    async release(executor: string, epoch: number): Promise<boolean> {
      const t = await this.load();
      t.release(String(executor), Number(epoch));
      await this.save(t);
      return true;
    }

    async stats(): Promise<LeaseTableStats> {
      return (await this.load()).stats();
    }

    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/stats')) return Response.json(await this.stats());
      return new Response('not found', { status: 404 });
    }
  };
}

export interface LeaseClientOptions {
  /** The coordinator's stub, for example `env.DB_COORDINATOR.get(env.DB_COORDINATOR.idFromName('global'))`. */
  coordinator: LeaseCoordinatorStub;
  /** This pool object's id, unique per object. */
  executor: string;
  /** Permits to ask for. */
  want: number;
  /** The gate to cap at the granted permits. */
  gate?: Gate | undefined;
  /** Renew when the lease has less than this left, in ms. Default 10000. */
  renewBeforeMs?: number | undefined;
  /**
   * When the coordinator cannot be reached: keep serving with the last lease until it expires, then
   * with `permits` (default 1), and try again after `retryMs` (default 1000, doubling to 30000).
   * The global budget is then exceeded by at most `permits` per object, never by a full pool.
   * false makes ensure() throw instead. Default on.
   */
  failOpen?: { permits?: number | undefined; retryMs?: number | undefined } | false | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

type HeldLease = Grant & { ttlMs: number };

/**
 * Holds a pool object's lease and keeps its gate's limit within it. Call `ensure()` before work: it
 * is O(1) with no network call while the lease has time left. Near the end it renews in the
 * background (the caller keeps the current lease); only with no valid lease does it wait. Concurrent
 * calls share one renewal (single flight). If the coordinator fails, it fails open (see `failOpen`).
 *
 * ```ts
 * const lease = new LeaseClient({ coordinator: env.DB_COORDINATOR.get(id), executor: 'pool-1', want: 8, gate });
 * await lease.ensure();
 * ```
 */
export class LeaseClient {
  private readonly coordinator: LeaseCoordinatorStub;
  private readonly executor: string;
  private readonly want: number;
  private readonly gate: Gate | undefined;
  private readonly renewBeforeMs: number;
  private readonly failOpen: { permits: number; retryMs: number } | null;
  private readonly now: () => number;
  private lease: HeldLease | null = null;
  private pending: Promise<HeldLease | null> | null = null;
  private failures = 0;
  private retryAt = -Infinity;
  private lastError: unknown = null;

  constructor({ coordinator, executor, want, gate, renewBeforeMs = 10000, failOpen = {}, now = () => Date.now() }: LeaseClientOptions) {
    this.coordinator = coordinator;
    this.executor = executor;
    this.want = want;
    this.gate = gate;
    this.renewBeforeMs = renewBeforeMs;
    this.failOpen = failOpen === false ? null : { permits: Math.max(1, Math.floor(failOpen.permits ?? 1)), retryMs: Math.max(1, failOpen.retryMs ?? 1000) };
    this.now = now;
  }

  /** True while the coordinator could not be reached and the object runs on a fallback. */
  get degraded(): boolean {
    return this.failures > 0;
  }

  /** The last coordinator error while degraded, else null. */
  get error(): unknown {
    return this.failures > 0 ? this.lastError : null;
  }

  /** The current lease. Renews or re-grants near its end; waits only when no valid lease is held. */
  async ensure(): Promise<HeldLease | null> {
    const t = this.now();
    const valid = this.lease !== null && this.lease.expiresAt > t;
    if (valid && (this.lease as HeldLease).expiresAt - t > this.renewBeforeMs) return this.lease;
    if (t < this.retryAt) return valid ? this.lease : null; // backing off after a failure
    const renewal = (this.pending ??= this.renew());
    if (valid) {
      renewal.catch(() => undefined); // off the request path: the current lease still holds
      return this.lease;
    }
    return renewal;
  }

  private async renew(): Promise<HeldLease | null> {
    try {
      if (this.lease && this.lease.expiresAt > this.now() && (await this.coordinator.renew(this.executor, this.lease.epoch))) {
        this.lease = { ...this.lease, expiresAt: this.now() + this.lease.ttlMs };
      } else {
        const g = await this.coordinator.grant(this.executor, this.want);
        this.lease = { ...g, ttlMs: g.expiresAt - this.now() };
        // At least one slot so the admin lane always progresses; the coordinator's budget is a
        // ceiling on the sum, and one slot per executor is part of sizing it.
        this.gate?.capAt(Math.max(1, g.granted));
      }
      this.failures = 0;
      this.lastError = null;
      this.retryAt = -Infinity;
      return this.lease;
    } catch (error) {
      if (!this.failOpen) throw error;
      this.failures += 1;
      this.lastError = error;
      this.retryAt = this.now() + Math.min(30_000, this.failOpen.retryMs * 2 ** Math.min(this.failures - 1, 15));
      if (this.lease && this.lease.expiresAt > this.now()) return this.lease;
      this.lease = null;
      this.gate?.capAt(this.failOpen.permits);
      return null;
    } finally {
      this.pending = null;
    }
  }

  /** Returns the lease to the coordinator. */
  async close(): Promise<void> {
    if (this.lease) await this.coordinator.release(this.executor, this.lease.epoch);
    this.lease = null;
  }
}

/**
 * The pool coordinator: one Durable Object per pool and cluster that every pool object reports to.
 *
 *   export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}
 *
 * What it does, all off the request path:
 *   - pool table   each pool object sends a heartbeat (`beat`) at most once per second while it has
 *                  traffic; the reply carries every other object's load, which the object passes to
 *                  Workers on its replies. Every Worker isolate then balances on the whole pool's load.
 *   - budget       with a global connection budget (`budget` or DB_GLOBAL_BUDGET), the same heartbeat
 *                  carries a lease: how many concurrent operations the object may run, so the sum
 *                  over all objects never exceeds what the cluster allows.
 *   - placement    the record of where the pool lives when the Workers use location 'auto'.
 *
 * Why a Durable Object and not a MongoDB collection: both are off the request path, so neither
 * changes a query's latency (measured in docs/benchmarks.md). A heartbeat is one Durable Object
 * request and costs your cluster nothing; a collection costs two database commands per object per
 * interval on the cluster the pool protects. The pool table is in memory: load is only meaningful for seconds, and a
 * restarted coordinator rebuilds it from the next heartbeats. Leases are stored (Durable Object
 * storage) on grant and release, so a restart never hands out permits twice.
 *
 * It sleeps with the pool: heartbeats only flow while pool objects have traffic, it sets no alarms
 * and holds no connections, so when the pool goes idle Cloudflare evicts it like any idle object.
 *
 * If it cannot be reached, pool objects keep serving (fail open): they keep their last lease and
 * try again with backoff. It is never on the path of a query.
 */
import { LeaseTable, type Lease } from '../admission/leases.js';
import type { WireLoad } from './protocol.js';
import type { Placement, DurableObjectBaseClass } from './object.js';

/** Durable Object storage, as `ctx.storage` provides it. */
interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

export interface MongoCoordinatorOptions<B extends DurableObjectBaseClass = DurableObjectBaseClass> {
  /** `DurableObject` from `cloudflare:workers`. */
  base: B;
  /**
   * Concurrent operations shared by every pool object of a pool (a global connection budget).
   * DB_GLOBAL_BUDGET in the environment overrides it. Unset or 0: no budget, only the pool table.
   */
  budget?: number | undefined;
  /** How long a lease lasts without a heartbeat, in ms. Default 30000. */
  leaseTtlMs?: number | undefined;
  /** Most permits one object may hold. Default unlimited (up to what it asks for). */
  maxPerObject?: number | undefined;
  /** Heartbeats older than this are not shared, in ms. Default 5000. */
  freshMs?: number | undefined;
}

/** A heartbeat from one pool object. */
export interface Beat {
  pool: string;
  slot: number;
  load: Pick<WireLoad, 'active' | 'limit' | 'queueMs'>;
  /** Permits wanted (the object's maxPoolSize). */
  want: number;
  /** The epoch of the lease the object holds, to renew it. */
  epoch?: number | undefined;
  /** The Cloudflare location of the object, when known. */
  colo?: string | null | undefined;
}

export interface BeatReply {
  /** The other objects of the pool: [slot, load ratio, age in ms]. */
  peers: Array<[number, number, number]>;
  /** The object's lease, or null when no budget is set (no limit). */
  lease: { granted: number; epoch: number; expiresAt: number } | null;
}

export interface CoordinatorRow {
  pool: string;
  slot: number;
  active: number;
  limit: number;
  queueMs: number;
  colo: string | null;
  /** When the last heartbeat arrived (epoch ms). */
  at: number;
  /** Permits held, when a budget is set. */
  permits: number | null;
}

export interface CoordinatorStats {
  budget: number | null;
  granted: number;
  objects: CoordinatorRow[];
  placement: Placement | null;
}

/** The coordinator's RPC methods. */
export interface MongoCoordinatorRpc {
  beat(beat: Beat): Promise<BeatReply>;
  /** The object closed its connection: return its permits now instead of at lease expiry. */
  leave(pool: string, slot: number, epoch?: number): Promise<boolean>;
  placementGet(): Promise<Placement | null>;
  placementClaim(token: string, leaseMs?: number): Promise<{ hint?: string | null; claimed?: boolean; wait?: boolean }>;
  placementSet(placement: Placement): Promise<boolean>;
}

export interface MongoCoordinator extends MongoCoordinatorRpc {
  stats(): Promise<CoordinatorStats>;
  fetch(request: Request): Promise<Response>;
}

type SavedLeases = { epoch: number; leases: Record<string, Lease> };

/**
 * Returns the coordinator class. Extend it, export it from your Worker, and bind it as
 * `MONGO_COORDINATOR` (the pool objects look for that binding).
 */
export function defineMongoCoordinator<B extends DurableObjectBaseClass>(options: MongoCoordinatorOptions<B>): new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoCoordinator {
  const { base, budget, leaseTtlMs = 30_000, maxPerObject = Infinity, freshMs = 5000 } = options;
  const Base = base as unknown as new (ctx: unknown, env: unknown) => object;

  const Coordinator = class MongoCoordinatorObject extends Base implements MongoCoordinator {
    private readonly storage: StorageLike | null;
    private readonly budget: number | null;
    private readonly rows = new Map<string, CoordinatorRow>();
    private leases: LeaseTable | null = null;
    private loading: Promise<LeaseTable | null> | null = null;
    private claim: { token: string; until: number } | null = null;

    constructor(ctx: unknown, env: Record<string, unknown>) {
      super(ctx, env);
      this.storage = ((ctx as { storage?: StorageLike } | null)?.storage ?? null) as StorageLike | null;
      const fromEnv = Number((env ?? {})['DB_GLOBAL_BUDGET']);
      const b = Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : (budget ?? 0);
      this.budget = b > 0 ? Math.floor(b) : null;
    }

    /** The lease table, restored once from storage. */
    private table(): Promise<LeaseTable | null> {
      if (this.budget === null) return Promise.resolve(null);
      if (this.leases) return Promise.resolve(this.leases);
      this.loading ??= (async () => {
        const table = new LeaseTable({ budget: this.budget as number, ttlMs: leaseTtlMs, maxBlock: maxPerObject });
        const saved = await this.storage?.get<SavedLeases>('leases');
        if (saved) {
          for (const [id, l] of Object.entries(saved.leases ?? {})) table.restore(id, l);
          table.epoch = Math.max(table.epoch, saved.epoch ?? 0);
        }
        this.leases = table;
        return table;
      })();
      return this.loading;
    }

    private async save(table: LeaseTable): Promise<void> {
      await this.storage?.put<SavedLeases>('leases', { epoch: table.epoch, leases: Object.fromEntries(table.leases) });
    }

    /** O(P) for P objects of the pool (at most 64), plus O(log E) for a lease. */
    async beat(input: Beat): Promise<BeatReply> {
      const pool = String(input?.pool ?? '');
      const slot = Number(input?.slot);
      if (!pool || !Number.isInteger(slot) || slot < 0) throw new TypeError('beat needs a pool and a slot');
      const t = Date.now();
      const key = `${pool}:${slot}`;
      const load = input.load ?? { active: 0, limit: 1, queueMs: 0 };
      let lease: BeatReply['lease'] = null;
      const table = await this.table();
      if (table) {
        if (input.epoch !== undefined && table.renew(key, Number(input.epoch))) {
          const l = table.leases.get(key) as Lease;
          lease = { granted: l.permits, epoch: l.epoch, expiresAt: l.expiresAt };
        } else {
          const g = table.grant(key, Math.max(1, Number(input.want) || 1));
          await this.save(table);
          lease = { granted: g.granted, epoch: g.epoch, expiresAt: g.expiresAt };
        }
      }
      this.rows.set(key, { pool, slot, active: Number(load.active) || 0, limit: Math.max(1, Number(load.limit) || 1), queueMs: Number(load.queueMs) || 0, colo: input.colo ?? null, at: t, permits: lease ? lease.granted : null });
      const peers: Array<[number, number, number]> = [];
      for (const r of this.rows.values()) {
        if (r.pool !== pool || r.slot === slot) continue;
        const age = t - r.at;
        if (age > freshMs) continue;
        peers.push([r.slot, Math.round((r.active / r.limit) * 1000) / 1000, age]);
      }
      return { peers, lease };
    }

    async leave(pool: string, slot: number, epoch?: number): Promise<boolean> {
      const key = `${pool}:${slot}`;
      this.rows.delete(key);
      const table = await this.table();
      if (table && epoch !== undefined) {
        table.release(key, Number(epoch));
        await this.save(table);
      }
      return true;
    }

    async placementGet(): Promise<Placement | null> {
      return (await this.storage?.get<Placement>('placement')) ?? null;
    }

    async placementClaim(token: string, leaseMs = 30_000): Promise<{ hint?: string | null; claimed?: boolean; wait?: boolean }> {
      const done = await this.placementGet();
      if (done && (done.hint || Date.now() - done.at < 3_600_000)) return { hint: done.hint };
      const now = Date.now();
      if (this.claim && this.claim.until > now && this.claim.token !== token) return { wait: true };
      this.claim = { token, until: now + leaseMs };
      return { claimed: true };
    }

    async placementSet(placement: Placement): Promise<boolean> {
      await this.storage?.put('placement', placement);
      this.claim = null;
      return true;
    }

    async stats(): Promise<CoordinatorStats> {
      const table = await this.table();
      return { budget: this.budget, granted: table?.granted() ?? 0, objects: [...this.rows.values()].sort((a, b) => a.slot - b.slot), placement: await this.placementGet() };
    }

    async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname.endsWith('/stats')) return Response.json(await this.stats());
      return new Response('not found', { status: 404 });
    }
  };
  return Coordinator as unknown as new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoCoordinator;
}

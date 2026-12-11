/**
 * Pool coordination: the shared load table and the global connection budget.
 *
 * Since 2.1 the pool coordinates itself: object 0 of each pool (`<prefix>-<cluster>-0`) hosts the
 * table, in memory, and keeps the leases in its own SQLite storage. Every other object sends it a
 * heartbeat (`coordBeat`) at most once per second while it has traffic. No second class, binding
 * or migration: `defineMongoObject` does it.
 *
 *   - pool table   each heartbeat carries the object's load; the reply carries every other
 *                  object's, which the object passes to Workers on its replies. Every Worker
 *                  isolate then balances on the whole pool's load.
 *   - budget       with a global connection budget (`coordinator: { budget }` or DB_GLOBAL_BUDGET),
 *                  the heartbeat also carries a lease: how many concurrent operations the object may
 *                  run, so the sum over all objects never exceeds what the cluster allows.
 *
 * Why object 0: the router fills it first and spills to the others only after it, so whenever any
 * object is busy, object 0 is almost always awake already. The table costs no extra object, no
 * extra wake and no extra duration. Heartbeats are in-memory work (microseconds) that interleave
 * with queries waiting on MongoDB; a lease write is one small SQLite row.
 *
 * It sleeps with the pool: heartbeats only flow while objects have traffic. If object 0 cannot be
 * reached, the others keep serving (fail open): they keep their last lease and retry with backoff.
 * It is never on the path of a query.
 *
 * `defineMongoCoordinator` (a separate coordinator class, 2.0) is deprecated: it still works for
 * code that exports it, but pool objects no longer call it.
 */
import { LeaseTable, type Lease } from '../admission/leases.js';
import type { WireLoad } from './protocol.js';
import { readPoolConfig } from '../pool/config.js';
import { planElastic } from '../pool/budget.js';
import type { Placement, DurableObjectBaseClass } from './object.js';

/** Durable Object storage, as `ctx.storage` provides it. */
interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

/** @deprecated Options of the deprecated standalone coordinator. */
export interface MongoCoordinatorOptions<B extends DurableObjectBaseClass = DurableObjectBaseClass> extends PoolCoordinatorOptions {
  /** `DurableObject` from `cloudflare:workers`. */
  base: B;
}

/** A heartbeat from one pool object. */
export interface Beat {
  pool: string;
  slot: number;
  load: Pick<WireLoad, 'active' | 'limit' | 'queueMs'>;
  /**
   * Permits wanted. Without elastic connections: the object's maxPoolSize. With them: the
   * operations it would run at once if allowed, plus its 2 monitoring sockets per node.
   */
  want: number;
  /**
   * Connections the object holds open now on its busiest node (operation sockets from the driver's
   * pool events, plus monitoring), when it knows. Sockets above its lease that have not closed yet
   * still count against the budget, so the budget holds while a shrinking object drains.
   */
  held?: number | undefined;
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
  /** Permits the object asked for at its last heartbeat. */
  want?: number | undefined;
  /** Connections it reported open at its last heartbeat. */
  held?: number | undefined;
}

export interface CoordinatorStats {
  budget: number | null;
  /** What the budget counts: connections per node (POOL_MAX_CONNECTIONS) or operations (DB_GLOBAL_BUDGET). */
  unit?: 'connections' | 'operations' | null;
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

/** POOL_MAX_CONNECTIONS (connections per node this app may use), or 0 when unset or invalid. */
export function connectionBudget(env: Record<string, unknown>): number {
  const n = Math.floor(Number(env['POOL_MAX_CONNECTIONS']));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Settings of the pool's built-in coordination (`defineMongoObject({ coordinator })`). */
export interface PoolCoordinatorOptions {
  /**
   * Concurrent operations shared by every object of a pool. DB_GLOBAL_BUDGET in the environment
   * overrides it, and POOL_MAX_CONNECTIONS (connections per node, monitoring included) overrides
   * both. Unset or 0: no budget, only the load table.
   */
  budget?: number | undefined;
  /** How long a lease lasts without a heartbeat, in ms. Default 30000. */
  leaseTtlMs?: number | undefined;
  /** Most permits one object may hold. Default unlimited (up to what it asks for). */
  maxPerObject?: number | undefined;
  /** Heartbeats older than this are not shared, in ms. Default 5000. */
  freshMs?: number | undefined;
}

/**
 * The coordination state one object hosts: the load table in memory, the leases in storage under
 * `key`. Used by pool object 0, and by the deprecated standalone coordinator.
 */
export class CoordinatorTable {
  private readonly storage: StorageLike | null;
  private readonly key: string;
  readonly budget: number | null;
  readonly unit: 'connections' | 'operations' | null;
  /** Connections: objects that may wake (POOL_SIZE), and what each costs while waking (kept free for every sleeping one). */
  private readonly poolSize: number;
  private readonly wakeCost: number;
  private readonly leaseTtlMs: number;
  private readonly maxPerObject: number;
  private readonly freshMs: number;
  private readonly rows = new Map<string, CoordinatorRow>();
  private leases: LeaseTable | null = null;
  private loading: Promise<LeaseTable | null> | null = null;

  constructor(storage: StorageLike | null, options: PoolCoordinatorOptions = {}, env: Record<string, unknown> = {}, key = 'leases') {
    this.storage = storage;
    this.key = key;
    const config = readPoolConfig(env);
    // With cells, each cell's object 0 shares only its cell's part of POOL_MAX_CONNECTIONS.
    // B1: lease only what readPoolConfig leaves after POOL_RESERVE_CONNECTIONS, split by cells (it used the raw total).
    const total = connectionBudget(env);
    const connections = total > 0 ? config.cellConnections : 0;
    const fromEnv = Number(env['DB_GLOBAL_BUDGET']);
    const b = connections > 0 ? connections : Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : (options.budget ?? 0);
    this.budget = b > 0 ? Math.floor(b) : null;
    this.unit = this.budget === null ? null : connections > 0 ? 'connections' : 'operations';
    this.poolSize = config.size;
    this.wakeCost = this.unit === 'connections' ? planElastic({ maxConnections: connections, poolSize: config.size, replicaSetMembers: config.replicaSetMembers, objectConnections: config.objectConnections }).wakeCost : 0;
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.maxPerObject = options.maxPerObject ?? Infinity;
    this.freshMs = options.freshMs ?? 5000;
  }

  /** The lease table, restored once from storage. */
  private table(): Promise<LeaseTable | null> {
    if (this.budget === null) return Promise.resolve(null);
    if (this.leases) return Promise.resolve(this.leases);
    this.loading ??= (async () => {
      const table = new LeaseTable({ budget: this.budget as number, ttlMs: this.leaseTtlMs, maxBlock: this.maxPerObject });
      const saved = await this.storage?.get<SavedLeases>(this.key);
      if (saved) {
        // Renewals extend leases in memory only, so a stored expiry may be older than the lease
        // really is. An object stops using its lease within one TTL of its last renewal, which
        // happened before this restart: until now + TTL, every stored lease may still be in use.
        const until = Date.now() + this.leaseTtlMs;
        for (const [id, l] of Object.entries(saved.leases ?? {})) table.restore(id, { ...l, expiresAt: Math.max(l.expiresAt, until) });
        table.epoch = Math.max(table.epoch, saved.epoch ?? 0);
      }
      this.leases = table;
      return table;
    })();
    return this.loading;
  }

  private async save(table: LeaseTable): Promise<void> {
    await this.storage?.put<SavedLeases>(this.key, { epoch: table.epoch, leases: Object.fromEntries(table.leases) });
  }

  /** O(P) for P objects of the pool (at most 64), plus O(log E) for a lease. */
  async beat(input: Beat): Promise<BeatReply> {
    const pool = String(input?.pool ?? '');
    const slot = Number(input?.slot);
    if (!pool || !Number.isInteger(slot) || slot < 0) throw new TypeError('beat needs a pool and a slot');
    const t = Date.now();
    const key = `${pool}:${slot}`;
    const load = input.load ?? { active: 0, limit: 1, queueMs: 0 };
    const want = Math.max(1, Math.floor(Number(input.want)) || 1);
    const held = Number.isFinite(Number(input.held)) && Number(input.held) >= 0 ? Math.floor(Number(input.held)) : undefined;
    let lease: BeatReply['lease'] = null;
    const table = await this.table();
    if (table) {
      // The object's fair share when the pool wants more than the budget (max-min fairness over
      // the fresh rows), and what is really free: other objects' sockets above their leases have
      // not closed yet, so they still count. Growth comes only from that room; an object above its
      // fair share is resized down and drains through the driver's idle close.
      // What the other objects of the pool cost: every awake one the most of its lease, the
      // connections it reported open (sockets above a smaller lease drain through the driver's idle
      // close, and count until they do) and wakeCost; every sleeping one wakeCost, because it may
      // wake at any time and open that much before its first lease. The grant comes only from what
      // is left, and is at least wakeCost when that fits, so by induction the sum stays inside the
      // budget. The target is the max-min fair share of the budget left after the sleepers.
      const { cost, asleep } = this.othersCost(pool, key, slot, t, table);
      const budget = this.budget as number;
      const room = budget - cost;
      const fair = this.fairShare(pool, key, want, t, budget - asleep * this.wakeCost);
      const target = Math.min(want, fair.share);
      const next = Math.max(0, Math.min(this.maxPerObject, room, Math.max(target, this.wakeCost)));
      const current = table.leases.get(key);
      // Hysteresis: while the pool wants no more than the budget, keep a lease that is still safe and
      // only a little above the target, instead of writing a new one every heartbeat (each new
      // lease is a storage write). Under contention the fair share always applies.
      const keep = !fair.contended && current !== undefined && current.permits > next && current.permits <= room && current.permits - next < Math.max(2, Math.ceil(current.permits * 0.2));
      if (current && input.epoch !== undefined && current.epoch === Number(input.epoch) && (current.permits === next || keep) && table.renew(key, current.epoch)) {
        lease = { granted: current.permits, epoch: current.epoch, expiresAt: current.expiresAt };
      } else {
        const g = table.grant(key, next);
        await this.save(table);
        lease = { granted: g.granted, epoch: g.epoch, expiresAt: g.expiresAt };
      }
    }
    this.rows.set(key, { pool, slot, active: Number(load.active) || 0, limit: Math.max(1, Number(load.limit) || 1), queueMs: Number(load.queueMs) || 0, colo: input.colo ?? null, at: t, permits: lease ? lease.granted : null, want, ...(held !== undefined ? { held } : {}) });
    const peers: Array<[number, number, number]> = [];
    for (const r of this.rows.values()) {
      if (r.pool !== pool || r.slot === slot) continue;
      const age = t - r.at;
      if (age > this.freshMs) continue;
      peers.push([r.slot, Math.round((r.active / r.limit) * 1000) / 1000, age]);
    }
    return { peers, lease };
  }

  /**
   * Max-min fair share of the budget for `key`: if the fresh rows of the pool want no more than the
   * budget, everyone gets what they want; otherwise water-filling, smallest wants first. O(P log P)
   * for P objects (at most 64).
   */
  private fairShare(pool: string, key: string, want: number, t: number, budget: number): { share: number; contended: boolean } {
    const wants: Array<[string, number]> = [[key, want]];
    let total = want;
    for (const [k, r] of this.rows) {
      if (k === key || r.pool !== pool || t - r.at > this.leaseTtlMs || r.want === undefined) continue;
      wants.push([k, r.want]);
      total += r.want;
    }
    if (total <= budget) return { share: want, contended: false };
    wants.sort((a, b) => a[1] - b[1]);
    let left = budget;
    for (let i = 0; i < wants.length; i += 1) {
      const [k, w] = wants[i] as [string, number];
      const share = Math.min(w, Math.floor(left / (wants.length - i)));
      if (k === key) return { share: Math.max(1, share), contended: true };
      left -= share;
    }
    return { share: 1, contended: true };
  }

  /**
   * What the other objects of the pool cost against the budget, and how many may still wake.
   * Awake: a live lease or a heartbeat within the lease TTL; cost max(lease, held, wakeCost).
   * Asleep: the rest of POOL_SIZE (or of the highest slot seen); wakeCost each. In operations
   * (DB_GLOBAL_BUDGET) wakeCost and held are 0, so this is the other leases. O(P).
   */
  private othersCost(pool: string, key: string, slot: number, t: number, table: LeaseTable): { cost: number; asleep: number } {
    table.granted(); // reclaim expired leases first
    const prefix = `${pool}:`;
    const awake = new Map<string, number>();
    let highest = slot;
    for (const [k, l] of table.leases) {
      if (k === key || !k.startsWith(prefix)) continue;
      awake.set(k, l.permits);
      const n = Number(k.slice(prefix.length));
      if (Number.isInteger(n) && n > highest) highest = n;
    }
    for (const [k, r] of this.rows) {
      if (k === key || r.pool !== pool || t - r.at > this.leaseTtlMs) continue;
      awake.set(k, Math.max(awake.get(k) ?? 0, r.held ?? 0));
      if (r.slot > highest) highest = r.slot;
    }
    let cost = 0;
    for (const c of awake.values()) cost += Math.max(c, this.wakeCost);
    const asleep = this.wakeCost > 0 ? Math.max(0, Math.max(this.poolSize, highest + 1) - 1 - awake.size) : 0;
    return { cost: cost + asleep * this.wakeCost, asleep };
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

  async stats(): Promise<Omit<CoordinatorStats, 'placement'>> {
    const table = await this.table();
    return { budget: this.budget, unit: this.unit, granted: table?.granted() ?? 0, objects: [...this.rows.values()].sort((a, b) => a.slot - b.slot) };
  }
}

/**
 * @deprecated Since 2.1 pool object 0 coordinates the pool itself (see `defineMongoObject`'s
 * `coordinator` option); no separate class or binding is needed. Kept so 2.0 code still builds.
 */
export function defineMongoCoordinator<B extends DurableObjectBaseClass>(options: MongoCoordinatorOptions<B>): new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoCoordinator {
  const { base, ...rest } = options;
  const Base = base as unknown as new (ctx: unknown, env: unknown) => object;

  const Coordinator = class MongoCoordinatorObject extends Base implements MongoCoordinator {
    private readonly storage: StorageLike | null;
    private readonly table: CoordinatorTable;
    private claim: { token: string; until: number } | null = null;

    constructor(ctx: unknown, env: Record<string, unknown>) {
      super(ctx, env);
      this.storage = ((ctx as { storage?: StorageLike } | null)?.storage ?? null) as StorageLike | null;
      this.table = new CoordinatorTable(this.storage, rest, env ?? {});
    }

    beat(input: Beat): Promise<BeatReply> {
      return this.table.beat(input);
    }

    leave(pool: string, slot: number, epoch?: number): Promise<boolean> {
      return this.table.leave(pool, slot, epoch);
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
      return { ...(await this.table.stats()), placement: await this.placementGet() };
    }

    async fetch(request: Request): Promise<Response> {
      if (new URL(request.url).pathname.endsWith('/stats')) return Response.json(await this.stats());
      return new Response('not found', { status: 404 });
    }
  };
  return Coordinator as unknown as new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoCoordinator;
}

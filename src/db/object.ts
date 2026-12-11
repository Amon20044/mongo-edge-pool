/**
 * The pool object: a ready-made Durable Object class that owns the MongoDB client and runs whatever
 * the Worker client (`mongoEdge`) sends it: any collection or database method, chained cursors,
 * server-side cursors read page by page, interactive transactions, and idempotent writes.
 *
 *   execute(request)
 *     1. protocol check and validation             (unknown or denied methods never run)
 *     2. object full?            → busy reply       (nothing ran: the Worker overflows)
 *     3. idempotent write?       → one transaction records the key with the result
 *     4. consolidation           identical reads in flight share one execution        O(k)
 *     5. micro-batching          findOne({ _id }) → one $in query; insertOne → insertMany   opt-in
 *     6. gate                    priority lanes, AIMD limit sized to the socket pool, CoDel → busy
 *     7. driver call             any method; cursors collected (capped at maxDocuments)
 *     8. reply                   result + this object's load (active, limit, queue delay)
 *
 *   cursorOpen / cursorNext / cursorClose   a server-side cursor kept for `cursorIdleMs`
 *   txBegin / txExecute / txCommit / txAbort an interactive transaction kept for `transactionIdleMs`
 *   probe / placementGet / placementClaim / placementSet   POOL_LOCATION=auto
 *   coordBeat / coordLeave / coordStats      pool coordination, hosted by object 0 of each pool
 *
 * Everything is injected: the Durable Object base class, the MongoClient class, the connection
 * string. MEP itself imports neither `cloudflare:workers` nor `mongodb`. Every client, cursor and
 * session belongs to one object instance: Cloudflare ties sockets to the object that opened them.
 */
import { TraceHistogram, bump } from '../core/trace.js';
import { createPoolHost, type PoolHost } from '../pool/host.js';
import { readPoolConfig } from '../pool/config.js';
import { MONITOR_SOCKETS, planConnections, planElastic } from '../pool/budget.js';
import { edgeClientOptions } from '../mongo.js';
import { Gate } from '../admission/gate.js';
import { OverloadError, DEFAULT_LANES, type Lane, type AcquireOptions } from '../admission/admission.js';
import { SingleFlight } from '../core/single-flight.js';
import { Batcher } from '../core/batcher.js';
import { fnv1a } from '../admission/router.js';
import { whereAmI } from '../timing.js';
import type { NamespaceLike } from '../pool/pool.js';
import { CoordinatorTable, type PoolCoordinatorOptions, type Beat, type BeatReply, type CoordinatorStats } from './coordinator.js';
import { ejsonCodec, bsonCodec, type BsonLike, type Codec } from './codec.js';
import { toWire } from './errors.js';
import {
  PROTOCOL_VERSION,
  MIN_PROTOCOL_VERSION,
  CURSOR_METHODS,
  isReadOnly,
  payloadKey,
  type CursorOpenRequest,
  type CursorReply,
  type OpCall,
  type OpReply,
  type OpRequest,
  type Payload,
  type TxBeginRequest,
  type TxReply,
  type WireLoad,
} from './protocol.js';

/** The parts of a MongoDB collection or database the object calls: any method. */
export interface CollectionLike {
  [method: string]: unknown;
}

/** The parts of a MongoDB database the object calls. */
export interface DbLike {
  collection(name: string): CollectionLike;
  command?(command: Record<string, unknown>): Promise<unknown>;
  [method: string]: unknown;
}

/** The parts of a client session used for transactions. */
export interface SessionLike {
  withTransaction<R>(fn: () => Promise<R>, options?: Record<string, unknown>): Promise<unknown>;
  startTransaction?(options?: Record<string, unknown>): void;
  commitTransaction?(): Promise<unknown>;
  abortTransaction?(): Promise<unknown>;
  endSession(): Promise<void>;
}

/** The parts of a MongoClient the object uses. The official driver's `MongoClient` fits. */
export interface MongoClientLike {
  connect(): Promise<unknown>;
  /** The driver's events; the object counts open sockets per node from `connectionCreated` and `connectionClosed`. */
  on?(event: string, listener: (event: { address?: string; reason?: string }) => void): unknown;
  close(): Promise<void>;
  db(name: string): DbLike;
  startSession?(): SessionLike;
}

/** A MongoClient constructor, such as `MongoClient` from `mongodb`. */
export type MongoClientClass = new (uri: string, options?: Record<string, unknown>) => MongoClientLike;

/** A Durable Object base class, such as `DurableObject` from `cloudflare:workers`. */
export type DurableObjectBaseClass = abstract new (ctx: never, env: never) => object;

/** Durable Object storage, as `ctx.storage` provides it. */
interface StorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
}

export interface MicroBatchOptions {
  /** How long a batch stays open, in ms. Default 2. */
  windowMs?: number | undefined;
  /** Largest batch. Default 100. */
  maxSize?: number | undefined;
  /** Batch findOne({ _id }) into one find({ _id: { $in } }). Default true. */
  findById?: boolean | undefined;
  /** Coalesce insertOne(doc) into one insertMany({ ordered: false }). Default false. */
  inserts?: boolean | undefined;
}

/** @deprecated The MongoDB pool board was removed in 2.1; pool object 0 coordinates the pool. Ignored. */
export type PoolBoardOptions = Record<string, unknown>;

export interface MongoObjectOptions<B extends DurableObjectBaseClass = DurableObjectBaseClass> {
  /**
   * Experiment instrumentation: service time on every execute reply (`load.svc`), per-object
   * counters and an event-loop lag sample in stats(). Off by default; O(1) per call when on.
   */
  instrument?: boolean | undefined;
  /** Experiment only: overrides for the adaptive operation limit (window, tolerance, cooldown …). */
  adaptiveOverrides?: Record<string, number> | undefined;
  /** `DurableObject` from `cloudflare:workers`. Cloudflare allows RPC only on classes that extend it. */
  base: B;
  /** `MongoClient` from `mongodb` (or a compatible client). */
  MongoClient: MongoClientClass;
  /** The variable that holds the connection string when a request carries none. Default 'MONGODB_URI'. */
  uriVar?: string | undefined;
  /** Extra MongoClient options, merged over `edgeClientOptions()`. `maxPoolSize` here wins over the budget. */
  clientOptions?: Record<string, unknown> | undefined;
  /** Admission lanes, most important first. Default: admin, user, batch, background. */
  lanes?: readonly Lane[] | undefined;
  /** Refuse new work while a standing queue longer than this exists, in ms (CoDel). null turns it off. Default 10. */
  targetDelayMs?: number | null | undefined;
  /** Largest number of documents one collected cursor (find, aggregate, …) may return. Default 10000. */
  maxDocuments?: number | undefined;
  /** Share identical concurrent reads. Default true. */
  consolidate?: boolean | undefined;
  /** Micro-batching. Default off. */
  batch?: MicroBatchOptions | false | undefined;
  /** Methods that may not be called. 'watch' is always refused (change streams need a long-lived connection). */
  deny?: readonly string[] | undefined;
  /** A server-side cursor with no reads for this long is closed, in ms. Default 30000. */
  cursorIdleMs?: number | undefined;
  /** An interactive transaction with no calls for this long is aborted, in ms. Default 30000. */
  transactionIdleMs?: number | undefined;
  /** Collection that records idempotency keys. Default 'mep_idempotency'. */
  idempotencyCollection?: string | undefined;
  /** How long an idempotency key is kept, in seconds (a TTL index). Default 86400. */
  idempotencyTtlSec?: number | undefined;
  /**
   * Pool coordination, built in: object 0 of each pool keeps the shared load table in memory and
   * the leases of a global connection budget in its own SQLite storage; the other objects send it
   * a heartbeat at most once per `beatMs` while they have traffic, never on the request path.
   * Default on, with no budget. Pass `{ budget }` (or set DB_GLOBAL_BUDGET) to cap the concurrent
   * operations of the whole pool. `false` turns coordination off (each object balances on its own
   * replies only). A string (2.0's coordinator binding name) is accepted and ignored.
   */
  coordinator?: PoolCoordinatorOptions | boolean | string | undefined;
  /**
   * The binding of this pool object class, which objects use to reach object 0. Default
   * 'MONGO_POOL'. Set it when you bound the class under another name.
   */
  binding?: string | undefined;
  /** Least time between two heartbeats of one object, in ms. Default 1000. */
  beatMs?: number | undefined;
  /** @deprecated Removed in 2.1 (the MongoDB pool board): ignored. */
  board?: unknown;
  /**
   * When every object is full, Workers send their call to one object marked `wait` (in rotation)
   * instead of failing; the object queues up to this many times maxInFlight more, each bounded by
   * its deadline. 0 turns waiting off (full means refused). Default 8.
   */
  waitQueue?: number | undefined;
  /**
   * In-flight calls a lane may use, as a share of maxInFlight, so low-priority work is refused
   * first and spills or waits elsewhere. Lanes not listed use 1. Default { batch: 0.75, background: 0.5 }.
   */
  laneShares?: Readonly<Record<string, number>> | undefined;
  /**
   * Extra in-flight calls only strict lanes (admin) may use, above maxInFlight: an admin call gets
   * into an object that user traffic has filled. Default 4.
   */
  adminReserve?: number | undefined;
  /**
   * Largest encoded reply, in bytes. Workers RPC carries at most 32 MiB per message; a larger result
   * fails with MongoEdgeResultTooLarge instead of a transport error. Default 30 MiB.
   */
  maxReplyBytes?: number | undefined;
  /** Target size of one streamed cursor page, in bytes (needs `bson` to measure). Default 4 MiB. */
  pageBytes?: number | undefined;
  /** The driver's BSON (`import { BSON } from 'mongodb'`), so values use the driver's classes. Optional. */
  bson?: BsonLike | undefined;
  /** Encoding of arguments and results. Must match the client's. Default relaxed Extended JSON. */
  codec?: Codec | undefined;
}

export interface MongoObjectStats {
  /** The Cloudflare location this object runs in (for example "FRA"), once known. */
  colo: string | null;
  clusters: Array<{
    cluster: string;
    active: number;
    limit: number;
    maxPoolSize: number;
    connection: { open: boolean; opens: number; closes: number };
    /**
     * MongoDB connections: operation sockets open on the busiest node (null until the driver reports
     * pool events), the gate's limit now, what it would take if its lease allowed, and whether the
     * limit is elastic (grows and shrinks between 1 and maxPoolSize).
     */
    connections: { open: number | null; limit: number; wanted: number; elastic: boolean; refusals: number; held: number | null; connectionErrors: number };
    gate: ReturnType<Gate['stats']>;
    consolidated: number;
    batched: { batches: number; items: number };
    cursors: number;
    transactions: number;
    /** The heartbeat to object 0: permits granted (null: no budget), and whether it is failing. Null when coordination is off. */
    coordinator: { granted: number | null; degraded: boolean; error: string | null } | null;
  }>;
  /** The pool table, on object 0 once it has received a heartbeat (its own counts too). */
  pool?: Omit<CoordinatorStats, 'placement'> | undefined;
}

export interface ProbeResult {
  ok: boolean;
  colo: string | null;
  /** Time to open a connection (TCP, TLS, auth), in ms. */
  connectMs: number;
  /** Best of three pings on the open connection, in ms. */
  rttMs: number;
  error?: string;
}

export interface Placement {
  hint: string | null;
  at: number;
  results?: Record<string, ProbeResult> | undefined;
}

/** The RPC methods of a pool object, as the Worker client calls them. */
export interface MongoObjectRpc {
  execute(request: OpRequest): Promise<OpReply>;
  cursorOpen(request: CursorOpenRequest): Promise<CursorReply>;
  cursorNext(cursorId: string, batchSize?: number): Promise<CursorReply>;
  cursorClose(cursorId: string): Promise<boolean>;
  txBegin(request: TxBeginRequest): Promise<TxReply>;
  txExecute(txId: string, request: OpRequest): Promise<OpReply>;
  txCommit(txId: string): Promise<OpReply>;
  txAbort(txId: string): Promise<boolean>;
  warm(uri?: string): Promise<{ ok: boolean; ms: number; error?: string }>;
  probe(uri?: string): Promise<ProbeResult>;
  placementGet(): Promise<Placement | null>;
  placementClaim(token: string, leaseMs?: number): Promise<{ hint?: string | null; claimed?: boolean; wait?: boolean }>;
  placementSet(placement: Placement): Promise<boolean>;
  /** Pool coordination, called on object 0 by the other objects. */
  coordBeat(beat: Beat): Promise<BeatReply>;
  coordLeave(pool: string, slot: number, epoch?: number): Promise<boolean>;
  coordStats(): Promise<Omit<CoordinatorStats, 'placement'>>;
}

export interface MongoObject extends MongoObjectRpc {
  stats(): Promise<MongoObjectStats>;
  fetch(request: Request): Promise<Response>;
}

/**
 * B2: the load an object reports is its gate's, not the host's. The host admits up to maxInFlight (64)
 * calls, but only the gate limit (8 to fair share) run; reporting host.active / 64 made a full gate look
 * 12 % busy, so routers kept sending to it and calls queued or were refused while peers sat idle.
 * `experimentHostLoad` keeps the 2.x report for A/B runs only.
 */
let experimentHostLoad = false;
function loadOf(rt: { host: { active: number; limit: number }; gate: { admission: { inFlight: number; waiting: number; limit: number; queueDelayMs: number } } }): WireLoad {
  const g = rt.gate.admission;
  if (experimentHostLoad) return { active: rt.host.active, limit: rt.host.limit, queueMs: g.queueDelayMs };
  return { active: g.inFlight + g.waiting, limit: Math.max(1, Math.min(rt.host.limit, g.limit)), queueMs: g.queueDelayMs };
}

/** How long a connection refusal holds an object's ceiling at the sockets it had, in ms. */
const REFUSAL_HOLD_MS = 15_000;

/** Experiment instrumentation: one id per isolate, set by the first instrumented object constructed in it. */
let isolateTag: string | null = null;

/** Where the options argument sits in each well-known method; others take options last. */
const OPTIONS_INDEX: Readonly<Record<string, number>> = {
  findOne: 1, find: 1, aggregate: 1, countDocuments: 1, estimatedDocumentCount: 0, distinct: 2,
  insertOne: 1, insertMany: 1, updateOne: 2, updateMany: 2, replaceOne: 2, deleteOne: 1, deleteMany: 1,
  findOneAndUpdate: 2, findOneAndReplace: 2, findOneAndDelete: 1, bulkWrite: 1, createIndex: 1,
  createIndexes: 1, dropIndex: 1, listIndexes: 0, command: 1, listCollections: 1, createCollection: 1,
  dropCollection: 1, drop: 0,
};

/** Reads that take maxTimeMS: the caller's deadline is passed to MongoDB for these. */
const TIMED_OPS: ReadonlySet<string> = new Set(['findOne', 'find', 'aggregate', 'countDocuments', 'estimatedDocumentCount', 'distinct', 'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete']);

/** Never callable: change streams hold a connection open for the stream, which a hibernating pool cannot. */
const ALWAYS_DENIED = new Set(['watch', 'constructor']);

/** Operation sockets on the node that has the most: Atlas limits connections per node. O(nodes). */
function busiestNode(sockets: ReadonlyMap<string, number>): number {
  let most = 0;
  for (const n of sockets.values()) if (n > most) most = n;
  return most;
}

interface Runtime {
  host: PoolHost<MongoClientLike>;
  gate: Gate;
  /** pool-0 enforces POOL_MAX_CONNECTIONS with leases counted in connections per node. */
  leased: boolean;
  /** The gate's limit grows and shrinks between 1 and maxPoolSize with load. */
  elastic: boolean;
  /** The limit an elastic gate starts at, and the least it shrinks to when healthy. */
  start: number;
  /**
   * With leases: the ceiling until object 0 grants a lease, and again whenever the lease runs out
   * unrenewed or the client closes. Object 0 keeps this much free for every sleeping object, so
   * waking never pushes the pool over the budget. Without leases: maxPoolSize.
   */
  wake: number;
  /** Operation sockets open per node, from the driver's pool events; empty until the driver reports any. */
  sockets: Map<string, number>;
  /** The driver reported pool events at least once, so `sockets` is real. */
  socketsKnown: boolean;
  /** New sockets the node refused (checkout failed with a connection error). */
  refusals: number;
  flights: SingleFlight<Payload>;
  finder: Batcher<{ id: unknown }, Payload> | null;
  inserter: Batcher<{ doc: Record<string, unknown> }, Payload> | null;
  maxPoolSize: number;
  ttlIndexed: Set<string>;
  /** The other objects' load, from the last heartbeat reply. */
  peers: PeerState;
  /** fnv1a of the connection string. */
  cluster: string;
  coord: CoordState;
}

/** Per runtime: the coordinator heartbeat and the lease it returned. */
interface CoordState {
  lastAt: number;
  running: boolean;
  epoch: number | undefined;
  /** Permits granted, or null without a budget. */
  granted: number | null;
  /** Local time after which the lease may have run out on object 0 (measured from when the heartbeat was sent). */
  leaseUntil: number;
  failures: number;
  retryAt: number;
  lastError: string | null;
}

/** Per runtime: the other objects' load as object 0 last returned it. */
interface PeerState {
  peers: Array<[number, number, number]>;
  readAt: number;
}

/** A value with an idle timeout: touched on use, expired (and cleaned up) when idle. */
interface Held<T> {
  value: T;
  rt: Runtime;
  lane: string;
  timer: ReturnType<typeof setTimeout> | null;
  release: () => void;
}

type Env = Record<string, unknown>;
type AsyncCursor = AsyncIterable<unknown> & { close?(): Promise<void> };
/** A server-side cursor and the one iterator every page reads from. */
type HeldCursor = { cursor: AsyncCursor; it: AsyncIterator<unknown> };
type TxValue = { session: SessionLike; client: MongoClientLike; db: string };

/**
 * Returns the pool object class. Extend it with a class of your own, export it from your Worker,
 * and bind it as a Durable Object.
 *
 * ```ts
 * import { DurableObject } from 'cloudflare:workers';
 * import { MongoClient, BSON } from 'mongodb';
 * import { defineMongoObject } from 'mongo-edge-pool/db';
 *
 * export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}
 * ```
 *
 * The returned class keeps the base class's instance type (Cloudflare's Durable Object brand), so
 * `DurableObjectNamespace<MongoPool>` and `wrangler types` work, and you can add RPC methods.
 */
export function defineMongoObject<B extends DurableObjectBaseClass>(options: MongoObjectOptions<B>): new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoObject {
  const {
    base,
    MongoClient,
    uriVar = 'MONGODB_URI',
    clientOptions = {},
    lanes,
    targetDelayMs = 10,
    maxDocuments = 10_000,
    consolidate = true,
    batch = false,
    deny = [],
    cursorIdleMs = 30_000,
    transactionIdleMs = 30_000,
    idempotencyCollection = 'mep_idempotency',
    idempotencyTtlSec = 86_400,
    coordinator = true,
    binding = 'MONGO_POOL',
    beatMs = 1000,
    waitQueue = 8,
    laneShares = { batch: 0.75, background: 0.5 },
    adminReserve = 4,
    maxReplyBytes = 30 * 1024 * 1024,
    pageBytes = 4 * 1024 * 1024,
    bson,
    instrument = false,
    adaptiveOverrides,
  } = options;
  if ((options as { experimentHostLoad?: boolean }).experimentHostLoad) experimentHostLoad = true;
  const coordOpts: PoolCoordinatorOptions | null = coordinator === false ? null : typeof coordinator === 'object' && coordinator ? coordinator : {};
  const peersFreshMs = coordOpts?.freshMs ?? 5000;
  const leaseTtlMs = coordOpts?.leaseTtlMs ?? 30_000;
  if (typeof MongoClient !== 'function') throw new TypeError('defineMongoObject needs the MongoClient class');
  const codec = options.codec ?? (bson ? bsonCodec(bson) : ejsonCodec);
  const denied = new Set([...ALWAYS_DENIED, ...deny]);
  const Base = base as unknown as new (ctx: unknown, env: unknown) => object;
  const invalid = (message: string): Error => Object.assign(new Error(message), { name: 'MongoEdgeInvalidRequest' });

  /**
   * One runtime (client, gate, batchers) per cluster per Durable Object instance, never per isolate:
   * Cloudflare ties sockets to the Durable Object that opened them.
   */
  function runtimeFor(runtimes: Map<string, Runtime>, uri: string, env: Env, onClosed?: (rt: Runtime) => void): Runtime {
    const existing = runtimes.get(uri);
    if (existing) return existing;
    const config = readPoolConfig(env);
    const requested = clientOptions['maxPoolSize'];
    // With POOL_MAX_CONNECTIONS and coordination, pool-0 shares the budget live: each object may grow
    // to a generous ceiling, and its lease keeps the pool inside the budget. Without coordination the
    // budget can only be split statically (planConnections). Without a budget: 8, as before.
    // With cells (POOL_CELLS), an object plans inside its cell's part of the budget.
    const leased = config.cellConnections > 0 && coordOpts !== null;
    const plan = leased ? planElastic({ maxConnections: config.cellConnections, poolSize: config.size, replicaSetMembers: config.replicaSetMembers, objectConnections: typeof requested === 'number' ? requested : config.objectConnections }) : null;
    const maxPoolSize =
      typeof requested === 'number' ? requested
      : plan ? plan.maxPoolSize
      : config.objectConnections > 0 ? config.objectConnections
      : config.cellConnections > 0 ? planConnections({ maxConnections: config.cellConnections, poolSize: config.size, replicaSetMembers: config.replicaSetMembers }).maxPoolSize
      : 8;
    const start = Math.min(8, maxPoolSize);
    // One jump to demand may take this object to its even share of the leasable budget, no further:
    // past it, growth is gradual, so the first busy objects cannot take a node's last sockets at once.
    const fairShare = config.cellConnections > 0 ? Math.max(start, Math.floor(config.cellConnections / config.size) - MONITOR_SOCKETS) : maxPoolSize;
    const elastic = maxPoolSize > start;
    const wake = plan ? plan.wake : maxPoolSize;
    const host = createPoolHost<MongoClientLike>({
      open: async () => {
        // Sockets open on demand up to maxPoolSize, and the driver closes them after maxIdleTimeMS,
        // so the gate's limit (and the lease) decides how many exist. Its pool events give the
        // real count per node, which the heartbeat reports so pool-0 counts draining sockets too.
        const client = new MongoClient(uri, edgeClientOptions({ ...clientOptions, maxPoolSize }));
        rt.sockets.clear();
        if (typeof client.on === 'function') {
          client.on('connectionCreated', (e) => {
            const at = String(e?.address ?? '');
            rt.socketsKnown = true;
            rt.sockets.set(at, (rt.sockets.get(at) ?? 0) + 1);
          });
          // The node refused a new socket (its connection limit, shared with other clients): hold this
          // object at the sockets it has for a while instead of reading the failures as slowness.
          client.on('connectionCheckOutFailed', (e) => {
            if (e?.reason !== 'connectionError') return;
            rt.refusals += 1;
            rt.gate.holdAt(Math.max(1, rt.socketsKnown ? busiestNode(rt.sockets) : rt.gate.admission.inFlight - 1), REFUSAL_HOLD_MS);
          });
          client.on('connectionClosed', (e) => {
            const at = String(e?.address ?? '');
            const n = (rt.sockets.get(at) ?? 1) - 1;
            if (n > 0) rt.sockets.set(at, n);
            else rt.sockets.delete(at);
          });
        }
        await client.connect();
        return client;
      },
      close: (client) => client.close(),
      idleMs: config.idleMs,
      maxInFlight: config.maxInFlight,
      timing: false,
      onEvent: (event) => {
        if (event.type === 'closed') onClosed?.(rt);
      },
    });
    // Elastic: start at 8, grow ×1.5 per healthy second while calls wait for a slot, shrink ×0.75
    // per second it uses under half, back off ×0.7 when MongoDB slows down or refuses.
    const gate = new Gate({ ...(lanes ? { lanes } : {}), limit: { initial: start, min: 1, max: maxPoolSize, ...(elastic ? { burst: 0.5, shrink: 0.75, floor: start, demandCeiling: fairShare } : {}), ...(adaptiveOverrides ?? {}) }, targetDelayMs });
    // Fail safe: until object 0 grants a lease, the object runs inside the wake reserve object 0 keeps for it.
    if (leased) gate.capAt(wake);
    const rt: Runtime = { host, gate, leased, elastic, start, wake, sockets: new Map(), socketsKnown: false, refusals: 0, flights: new SingleFlight<Payload>(), finder: null, inserter: null, maxPoolSize, ttlIndexed: new Set(), peers: { peers: [], readAt: -Infinity }, cluster: fnv1a(uri).toString(36), coord: { lastAt: -Infinity, running: false, epoch: undefined, granted: null, leaseUntil: 0, failures: 0, retryAt: 0, lastError: null } };
    if (batch) {
      const windowMs = batch.windowMs ?? 2;
      const maxSize = batch.maxSize ?? 100;
      if (batch.findById !== false) rt.finder = new Batcher({ windowMs, maxSize, execute: (key, items) => findByIds(rt, key, items) });
      if (batch.inserts) rt.inserter = new Batcher({ windowMs, maxSize, execute: (key, items) => insertMany(rt, key, items) });
    }
    runtimes.set(uri, rt);
    return rt;
  }

  /** One batched find for many findOne({ _id }) calls. key = db \0 coll \0 lane \0 projection. */
  async function findByIds(rt: Runtime, key: string, items: Array<{ id: unknown }>): Promise<Array<Payload | Error>> {
    const [db, coll, lane, projectionText] = key.split('\0') as [string, string, string, string];
    const projection = codec.decode(projectionText) as Record<string, unknown> | null;
    const ids = items.map((i) => i.id);
    const docs = await rt.host.run((client) =>
      rt.gate.run(lane, async () => {
        const collection = collectionOf(client, db, coll);
        const find = collection['find'] as (f: unknown, o?: unknown) => { toArray(): Promise<Array<Record<string, unknown>>> };
        return find.call(collection, { _id: { $in: ids } }, projection ? { projection } : undefined).toArray();
      })
    );
    const byId = new Map<string, Record<string, unknown>>();
    for (const doc of docs) byId.set(payloadKey(codec.encode(doc['_id'])), doc);
    return items.map((i) => codec.encode(byId.get(payloadKey(codec.encode(i.id))) ?? null));
  }

  /** One insertMany for many insertOne calls; a duplicate key fails only its own caller. */
  async function insertMany(rt: Runtime, key: string, items: Array<{ doc: Record<string, unknown> }>): Promise<Array<Payload | Error>> {
    const [db, coll, lane] = key.split('\0') as [string, string, string];
    const docs = items.map((i) => i.doc);
    const failed = new Map<number, Error>();
    await rt.host.run((client) =>
      rt.gate.run(lane, async () => {
        const collection = collectionOf(client, db, coll);
        try {
          await (collection['insertMany'] as (d: unknown[], o: unknown) => Promise<unknown>).call(collection, docs, { ordered: false });
        } catch (error) {
          const writeErrors = (error as { writeErrors?: unknown }).writeErrors;
          const list = Array.isArray(writeErrors) ? writeErrors : writeErrors ? [writeErrors] : null;
          if (!list) throw error; // not a per-document failure: every caller fails
          for (const we of list as Array<{ index: number; errmsg?: string; code?: number }>) {
            failed.set(we.index, Object.assign(new Error(we.errmsg ?? 'write error'), { name: 'MongoBulkWriteError', code: we.code }));
          }
        }
      })
    );
    return items.map((i, index) => failed.get(index) ?? codec.encode({ acknowledged: true, insertedId: i.doc['_id'] }));
  }

  /** Puts `session` into a method's options argument. */
  function withSession(op: string, args: unknown[], session: SessionLike): unknown[] {
    const out = [...args];
    const at = OPTIONS_INDEX[op] ?? out.length;
    while (out.length < at) out.push(undefined);
    out[at] = { ...((out[at] as Record<string, unknown> | undefined) ?? {}), session };
    return out;
  }

  /** Reads a cursor into an array, refusing more than maxDocuments. */
  async function collect(cursor: AsyncCursor): Promise<unknown[]> {
    const out: unknown[] = [];
    for await (const doc of cursor) {
      if (out.length >= maxDocuments) {
        await cursor.close?.();
        throw Object.assign(new Error(`more than ${maxDocuments} documents; add a limit, or iterate with for await`), { name: 'MongoEdgeResultTooLarge' });
      }
      out.push(doc);
    }
    return out;
  }

  /** Calls any method; applies a cursor chain; returns a cursor (raw) or the awaited result. */
  /**
   * Driver handles, cached per client: MongoClient.db() and Db.collection() build a new handle and
   * re-resolve options on every call, which measured 10 % of an object's CPU per operation
   * (bench/percall.mjs --mode driver, profile). Handles are immutable; sessions and options are still
   * passed per operation, so semantics are unchanged. Bounded: 256 databases and 1,024 collections per
   * client (cleared when exceeded); a closed client's entry goes with it (WeakMap). O(1).
   */
  const handles = new WeakMap<object, Map<string, { db: DbLike; colls: Map<string, CollectionLike> }>>();
  function dbOf(client: MongoClientLike, name: string): { db: DbLike; colls: Map<string, CollectionLike> } {
    let byDb = handles.get(client);
    if (!byDb) handles.set(client, (byDb = new Map()));
    let entry = byDb.get(name);
    if (!entry) {
      if (byDb.size >= 256) byDb.clear();
      entry = { db: client.db(name), colls: new Map() };
      byDb.set(name, entry);
    }
    return entry;
  }
  function collectionOf(client: MongoClientLike, db: string, coll: string): CollectionLike {
    const entry = dbOf(client, db);
    let c = entry.colls.get(coll);
    if (!c) {
      if (entry.colls.size >= 1024) entry.colls.clear();
      c = entry.db.collection(coll);
      entry.colls.set(coll, c);
    }
    return c;
  }

  async function invoke(client: MongoClientLike, db: string, call: OpCall, args: unknown[], session: SessionLike | null): Promise<{ cursor: AsyncCursor } | { value: unknown }> {
    const op = String(call.op);
    if (!op || op.startsWith('_') || denied.has(op)) throw invalid(op === 'watch' ? 'watch (change streams) is not supported: it needs a connection that stays open; use a server or a container' : `${op} is not allowed`);
    const target = call.target === 'db' ? (dbOf(client, db).db as unknown as CollectionLike) : collectionOf(client, db, call.coll);
    const method = target[op];
    if (typeof method !== 'function') throw invalid(`${call.target === 'db' ? 'db' : 'collection'}.${op} is not a method of this driver`);
    let result: unknown = method.apply(target, session ? withSession(op, args, session) : args);
    for (const [m, encoded] of call.chain ?? []) {
      if (!CURSOR_METHODS.has(m)) throw invalid(`cursor.${m} is not allowed`);
      const fn = (result as Record<string, unknown> | null)?.[m];
      if (typeof fn !== 'function') throw invalid(`${op}() did not return a cursor with ${m}()`);
      const chainArgs = codec.decode(encoded);
      result = (fn as (...a: unknown[]) => unknown).apply(result, Array.isArray(chainArgs) ? chainArgs : [chainArgs]);
    }
    const isCursor = !!result && typeof result === 'object' && typeof (result as AsyncCursor)[Symbol.asyncIterator] === 'function' && typeof (result as { then?: unknown }).then !== 'function';
    if (isCursor) return { cursor: result as AsyncCursor };
    return { value: plain(await result) };
  }

  /**
   * Driver handles cannot cross the network: a Collection becomes `{ name, namespace }` and a Db
   * becomes `{ name }` (createCollection, rename, collections). Other values pass unchanged. O(n).
   */
  function plain(value: unknown): unknown {
    if (Array.isArray(value)) return value.some(isHandle) ? value.map(plain) : value;
    if (!isHandle(value)) return value;
    const v = value as { collectionName?: string; namespace?: string; databaseName?: string };
    return typeof v.collectionName === 'string' ? { name: v.collectionName, namespace: v.namespace } : { name: v.databaseName };
  }
  function isHandle(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const v = value as { collectionName?: unknown; databaseName?: unknown; find?: unknown; collection?: unknown };
    return (typeof v.collectionName === 'string' && typeof v.find === 'function') || (typeof v.databaseName === 'string' && typeof v.collection === 'function');
  }

  /** Runs one call to completion and returns its plain result (cursors collected). */
  /**
   * Runs one call to completion and returns its plain result (cursors collected). With a deadline,
   * reads get `maxTimeMS` = the time the caller still waits, so MongoDB stops work nobody will
   * read; a read that would start after the deadline is not started. Writes are never cut short:
   * use an idempotency key to retry them safely.
   */
  async function perform(client: MongoClientLike, db: string, call: OpCall, args: unknown[], session: SessionLike | null = null, deadline: number | null = null): Promise<unknown> {
    const timed = deadline !== null && call.target !== 'db' && TIMED_OPS.has(String(call.op)) ? withMaxTime(call, args, deadline) : args;
    const out = await invoke(client, db, call, timed, session);
    return 'cursor' in out ? collect(out.cursor) : out.value;
  }

  /** Copies `args` with maxTimeMS set to the lower of the caller's and the time left. O(1). */
  function withMaxTime(call: OpCall, args: unknown[], deadline: number): unknown[] {
    const left = Math.floor(deadline - Date.now());
    if (left <= 0) throw Object.assign(new Error('the caller stopped waiting before this read started'), { name: 'MongoEdgeTimeoutError' });
    if (call.op === 'aggregate') {
      const [pipeline] = args as [unknown];
      if (Array.isArray(pipeline) && pipeline.some((st) => st && typeof st === 'object' && ('$out' in st || '$merge' in st))) return args;
    }
    const at = OPTIONS_INDEX[String(call.op)] ?? args.length;
    const out = [...args];
    while (out.length < at) out.push(undefined);
    const opts = { ...((out[at] as Record<string, unknown> | undefined) ?? {}) };
    const own = typeof opts['maxTimeMS'] === 'number' ? (opts['maxTimeMS'] as number) : Infinity;
    opts['maxTimeMS'] = Math.min(own, left);
    out[at] = opts;
    return out;
  }

  /** Runs a call inside a session's transaction; an idempotency key is checked and stored in it. */
  async function performKeyed(rt: Runtime, client: MongoClientLike, db: string, call: OpCall, args: unknown[], session: SessionLike, deadline: number | null): Promise<unknown> {
    if (!call.idempotencyKey) return perform(client, db, call, args, session, deadline);
    const store = collectionOf(client, db, idempotencyCollection);
    ensureTtl(rt, client, db);
    const prev = (await (store['findOne'] as (f: unknown, o: unknown) => Promise<unknown>).call(store, { _id: call.idempotencyKey }, { session })) as { result?: unknown } | null;
    if (prev) return codec.decode(storedPayload(prev.result));
    const value = await perform(client, db, call, args, session, deadline);
    await (store['insertOne'] as (d: unknown, o: unknown) => Promise<unknown>).call(store, { _id: call.idempotencyKey, op: call.op, coll: call.coll, result: encodeResult(value), at: new Date() }, { session });
    return value;
  }

  /** The idempotency store's TTL index, created once per database in the background. */
  function ensureTtl(rt: Runtime, client: MongoClientLike, db: string): void {
    if (rt.ttlIndexed.has(db)) return;
    rt.ttlIndexed.add(db);
    const store = collectionOf(client, db, idempotencyCollection);
    void (store['createIndex'] as (k: unknown, o: unknown) => Promise<unknown>).call(store, { at: 1 }, { expireAfterSeconds: idempotencyTtlSec }).catch(() => rt.ttlIndexed.delete(db));
  }

  /** Bytes a payload takes on the wire (UTF-8 for text). O(n), no allocation. */
  function payloadBytes(p: Payload): number {
    if (typeof p !== 'string') return p.byteLength;
    if (p.length * 3 <= maxReplyBytes) return p.length; // cannot exceed the cap: skip the count
    let n = 0;
    for (let i = 0; i < p.length; i += 1) {
      const c = p.charCodeAt(i);
      n += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdbff ? (i++, 4) : 3;
    }
    return n;
  }

  function encodeResult(value: unknown): Payload {
    let payload: Payload;
    try {
      payload = codec.encode(value);
    } catch (error) {
      throw Object.assign(new Error(`the result cannot be sent back (${(error as Error)?.message ?? error}); return plain data`), { name: 'MongoEdgeUnserializable' });
    }
    const bytes = payloadBytes(payload);
    if (bytes > maxReplyBytes) {
      throw Object.assign(new Error(`the result is ${(bytes / 1048576).toFixed(1)} MiB, over maxReplyBytes (${(maxReplyBytes / 1048576).toFixed(0)} MiB; Workers RPC carries at most 32 MiB): stream it with for await, or add a limit or a projection`), { name: 'MongoEdgeResultTooLarge' });
    }
    return payload;
  }


  /** A stored result: text as is; bytes come back as a BSON Binary (its used length is `position`). */
  function storedPayload(r: unknown): Payload {
    if (typeof r === 'string' || r instanceof Uint8Array) return r;
    const b = r as { buffer?: unknown; position?: unknown } | null;
    if (b && b.buffer instanceof Uint8Array) return typeof b.position === 'number' ? b.buffer.subarray(0, b.position) : b.buffer;
    return codec.encode(null);
  }

  /** A write that runs at most once per key: the key and the encoded result are stored in the same transaction. */
  async function idempotent(rt: Runtime, client: MongoClientLike, db: string, call: OpCall, args: unknown[]): Promise<Payload> {
    if (typeof client.startSession !== 'function') throw invalid('idempotency keys need sessions (a replica set)');
    const store = collectionOf(client, db, idempotencyCollection);
    ensureTtl(rt, client, db);
    const key = call.idempotencyKey as string;
    const session = client.startSession();
    let payload: Payload | null = null;
    try {
      await session.withTransaction(async () => {
        payload = null;
        const prev = (await (store['findOne'] as (f: unknown, o: unknown) => Promise<unknown>).call(store, { _id: key }, { session })) as { result?: unknown } | null;
        if (prev) {
          payload = storedPayload(prev.result);
          return;
        }
        const encoded = encodeResult(await perform(client, db, call, args, session));
        await (store['insertOne'] as (d: unknown, o: unknown) => Promise<unknown>).call(store, { _id: key, op: call.op, coll: call.coll, result: encoded, at: new Date() }, { session });
        payload = encoded;
      });
    } catch (error) {
      // Two requests with the same key at once: the loser's key insert hits a duplicate key once the
      // winner has committed. The winner's result is stored; return it.
      const e = error as { code?: unknown; message?: unknown };
      if (e.code !== 11000 || !String(e.message).includes(idempotencyCollection)) throw error;
      const prev = (await (store['findOne'] as (f: unknown) => Promise<unknown>).call(store, { _id: key })) as { result?: unknown } | null;
      if (!prev) throw error;
      payload = storedPayload(prev.result);
    } finally {
      await session.endSession();
    }
    return payload ?? codec.encode(null);
  }

  /** findOne({ _id: value }) with at most a projection that keeps _id: eligible for batching. */
  function byIdTarget(call: OpCall, args: unknown[]): { id: unknown; projection: unknown } | null {
    if (call.target === 'db' || call.chain?.length || call.idempotencyKey) return null;
    const [filter, opts] = args as [Record<string, unknown> | undefined, Record<string, unknown> | undefined];
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return null;
    const keys = Object.keys(filter);
    if (keys.length !== 1 || keys[0] !== '_id') return null;
    const id = filter['_id'];
    if (id && typeof id === 'object' && Object.keys(id).some((k) => k.startsWith('$'))) return null;
    if (opts && Object.keys(opts).some((k) => k !== 'projection')) return null;
    const projection = opts?.['projection'] as Record<string, unknown> | undefined;
    if (projection && (projection['_id'] === 0 || projection['_id'] === false)) return null;
    return { id, projection: projection ?? null };
  }

  /** Checks a call's shape (op, chain, collection) without decoding its payload. O(chain length). */
  function checkCall(call: OpCall): void {
    if (!call || typeof call.op !== 'string' || !call.op) throw invalid('operation name required');
    if (call.op.startsWith('_') || denied.has(call.op)) throw invalid(call.op === 'watch' ? 'watch (change streams) is not supported: it needs a connection that stays open; use a server or a container' : `${call.op} is not allowed`);
    for (const [m] of call.chain ?? []) if (!CURSOR_METHODS.has(m)) throw invalid(`cursor.${m} is not allowed`);
    if (call.target !== 'db' && (typeof call.coll !== 'string' || !call.coll)) throw invalid('collection name required');
  }

  /** Checks the call, then decodes its arguments. O(payload). */
  function argsOf(call: OpCall): unknown[] {
    checkCall(call);
    const args = codec.decode(call.args);
    if (!Array.isArray(args)) throw invalid('arguments must be an array');
    return args;
  }

  /**
   * A request marked `wait` comes from a Worker that found every object full: instead of refusing at
   * maxInFlight, the object queues it (up to `waitQueue` × maxInFlight more), bounded by its
   * deadline, and skips the CoDel refusal. Requests not marked `wait` are refused at once, so they
   * spill to a free object first.
   */
  const strictLanes = new Set((lanes ?? DEFAULT_LANES).filter((l) => l.strict).map((l) => l.name));
  /**
   * Admission at the door, by lane: strict lanes (admin) may go `adminReserve` above maxInFlight;
   * low-priority lanes stop at their share of it; a call marked `wait` may queue `waitQueue` times
   * maxInFlight more. O(1).
   */
  const admitOptions = (rt: Runtime, request: { wait?: boolean | undefined; lane?: string | undefined }): { extra: number; cap: number } => {
    const lane = request.lane ?? 'user';
    const share = laneShares[lane] ?? 1;
    const cap = Math.max(1, Math.floor(rt.host.limit * Math.min(1, Math.max(0, share))));
    let extra = request.wait ? Math.ceil(cap * waitQueue) : 0;
    if (strictLanes.has(lane)) extra += Math.max(0, adminReserve);
    return { extra, cap };
  };
  const gateOptions = (request: { wait?: boolean | undefined; budgetMs?: number | undefined; maxQueueMs?: number | undefined }): AcquireOptions => ({
    timeoutMs: Math.min(request.budgetMs ?? 30_000, typeof request.maxQueueMs === 'number' && request.maxQueueMs >= 0 ? request.maxQueueMs : Infinity),
    patient: request.wait === true,
  });

  const abortTx = async (h: Held<TxValue>): Promise<void> => {
    await h.value.session.abortTransaction?.();
    await h.value.session.endSession();
  };
  const closeCursor = async (h: Held<HeldCursor>): Promise<void> => {
    await h.value.cursor.close?.();
  };

  const PoolObject = class MongoPoolObject extends Base implements MongoObject {
    private readonly vars: Env;
    private readonly storage: StorageLike | null;
    /** This object's clients, one per cluster. Never shared with another object. */
    private readonly runtimes = new Map<string, Runtime>();
    private readonly cursors = new Map<string, Held<HeldCursor>>();
    private readonly txs = new Map<string, Held<TxValue>>();
    private claim: { token: string; until: number } | null = null;
    /** The pool, slot and object-name base Workers address this object by (learned from requests). */
    private me: { pool: string; slot: number; base: string | null } | null = null;
    private readonly keepAlive: ((p: Promise<unknown>) => void) | null;
    /** This object's id, to check that `binding` names this class. */
    private readonly selfId: { equals?(other: unknown): boolean } | null;
    /** The pool's own namespace, to reach object 0: undefined until first needed. */
    private poolNs: NamespaceLike<unknown> | null | undefined = undefined;
    /** The pool table, hosted when this object is object 0 (or is sent heartbeats). */
    private table: CoordinatorTable | null = null;
    /** POOL_CELLS as this object reads it: the budget split it plans and leases with. */
    private readonly cells: number;
    /** Experiment counters (instrument: true), per incarnation of this object. */
    private readonly inst = instrument ? { isolate: (isolateTag ??= crypto.randomUUID().slice(0, 8)), incarnation: crypto.randomUUID().slice(0, 8), bornAt: Date.now(), calls: 0, ok: 0, refused: {} as Record<string, number>, failed: 0, beatsIn: 0, svc: new TraceHistogram(), svcOk: new TraceHistogram(), lag: new TraceHistogram(), lastCallAt: 0, maxActive: 0 } : null;
    /** Event-loop lag sampler (instrument only): a 10 ms timer chain while calls arrive, stopped 2 s after the last. */
    private lagTimer: ReturnType<typeof setTimeout> | null = null;

    private sampleLag(): void {
      const inst = this.inst;
      if (!inst || this.lagTimer) return;
      const tick = (): void => {
        const due = Date.now() + 10;
        this.lagTimer = setTimeout(() => {
          inst.lag.record(Date.now() - due);
          if (Date.now() - inst.lastCallAt < 2000) tick();
          else this.lagTimer = null;
        }, 10);
        (this.lagTimer as { unref?: () => void } | null)?.unref?.(); // B7
      };
      tick();
    }

    constructor(ctx: unknown, env: Env) {
      super(ctx, env);
      this.vars = env ?? {};
      this.cells = readPoolConfig(this.vars).cells;
      this.storage = ((ctx as { storage?: StorageLike } | null)?.storage ?? null) as StorageLike | null;
      const wu = (ctx as { waitUntil?: (p: Promise<unknown>) => void } | null)?.waitUntil;
      this.keepAlive = typeof wu === 'function' ? wu.bind(ctx) : null;
      this.selfId = ((ctx as { id?: unknown } | null)?.id ?? null) as { equals?(other: unknown): boolean } | null;
    }

    /** The pool table this object hosts, created on first use. Leases live in this object's storage. */
    private hosted(): CoordinatorTable {
      this.table ??= new CoordinatorTable(this.storage, coordOpts ?? {}, this.vars, 'mep:leases');
      return this.table;
    }

    /**
     * Object 0 of this pool: this object itself (no RPC), or a stub through the pool's own binding.
     * Throws when the binding is missing or does not name this class, so the heartbeat reports it.
     */
    private coordTarget(me: { pool: string; slot: number; base: string | null }): Pick<MongoObjectRpc, 'coordBeat' | 'coordLeave'> {
      if (me.slot === 0) {
        const table = this.hosted();
        return { coordBeat: (b) => table.beat(b), coordLeave: (p, s, e) => table.leave(p, s, e) };
      }
      if (!me.base) throw new Error('the Worker did not say which pool this object belongs to: deploy the Worker and the pool object together');
      if (this.poolNs === undefined) {
        const ns = this.vars[binding] as NamespaceLike<unknown> | undefined;
        let ok = Boolean(ns && typeof ns.idFromName === 'function' && typeof ns.get === 'function');
        if (ok && this.selfId && typeof this.selfId.equals === 'function') ok = this.selfId.equals((ns as NamespaceLike<unknown>).idFromName(`${me.base}-${me.slot}`));
        this.poolNs = ok ? (ns as NamespaceLike<unknown>) : null;
      }
      if (!this.poolNs) throw new Error(`the pool's binding ${binding} was not found or does not name this class: pass binding to defineMongoObject`);
      const ns = this.poolNs;
      return ns.get(ns.idFromName(`${me.base}-0`) as never) as MongoObjectRpc;
    }

    /**
     * Heartbeat to object 0, at most once per beatMs, never awaited by a request. Applies the peers
     * and the lease it returns. On failure: keep the last lease (fail open) and back off 1 s, 2 s, …
     * up to 30 s.
     */
    private beat(rt: Runtime, me: { pool: string; slot: number; base: string | null }): void {
      const c = rt.coord;
      const t = Date.now();
      // Fail safe: a lease that was not renewed in time may already be granted to another object.
      // Drop to the wake reserve (object 0 keeps it for objects it no longer hears from) until it answers again.
      if (c.granted !== null && rt.leased && t >= c.leaseUntil) {
        c.epoch = undefined;
        c.granted = null;
        rt.gate.capAt(rt.wake);
      }
      if (c.running || t < c.retryAt || t - c.lastAt < beatMs) return;
      c.running = true;
      c.lastAt = t;
      const load = loadOf(rt);
      const key = me.base ?? me.pool;
      // In connections (POOL_MAX_CONNECTIONS), an object costs its operation sockets plus the
      // driver's 2 monitoring sockets on each node; Atlas limits connections per node.
      const extra = rt.leased ? MONITOR_SOCKETS : 0;
      const want = (rt.elastic ? rt.gate.adaptive.wanted() : rt.maxPoolSize) + extra;
      const held = rt.leased && rt.socketsKnown ? busiestNode(rt.sockets) + extra : undefined;
      const work = whereAmI()
        .catch(() => null)
        .then((colo) => this.coordTarget(me).coordBeat({ pool: key, slot: me.slot, load, want, ...(held !== undefined ? { held } : {}), colo, ...(c.epoch !== undefined ? { epoch: c.epoch } : {}) }))
        .then(
          (reply) => {
            rt.peers.peers = Array.isArray(reply.peers) ? reply.peers : [];
            rt.peers.readAt = Date.now();
            if (reply.lease) {
              c.epoch = reply.lease.epoch;
              c.granted = reply.lease.granted;
              c.leaseUntil = t + leaseTtlMs;
              rt.gate.capAt(Math.max(1, reply.lease.granted - extra));
            } else if (c.granted !== null) {
              c.epoch = undefined;
              c.granted = null;
              rt.gate.capAt(rt.maxPoolSize); // the budget was removed
            }
            c.failures = 0;
            c.retryAt = 0;
            c.lastError = null;
          },
          (error: unknown) => {
            c.failures += 1;
            c.lastError = String((error as Error)?.message ?? error);
            c.retryAt = Date.now() + Math.min(30_000, 1000 * 2 ** Math.min(c.failures - 1, 5));
          }
        )
        .finally(() => {
          c.running = false;
        });
      this.keepAlive?.(work);
    }

    /** The connection closed (idle): return the lease at once, so other objects can use it. */
    private left(rt: Runtime): void {
      const me = this.me;
      const epoch = rt.coord.epoch;
      rt.coord.epoch = undefined;
      rt.coord.granted = null;
      rt.coord.lastAt = -Infinity;
      rt.peers.peers = [];
      // The lease is returned: start over inside the wake reserve, so a reopened client never runs on
      // a lease that object 0 may have given to someone else.
      if (rt.leased) rt.gate.capAt(rt.wake);
      if (rt.elastic) rt.gate.reset(rt.start);
      if (!coordOpts || !me) return;
      const work = Promise.resolve()
        .then(() => this.coordTarget(me).coordLeave(me.base ?? me.pool, me.slot, epoch))
        .catch(() => false);
      this.keepAlive?.(work);
    }

    // ── pool coordination (object 0) ──────────────────────────────────────────────────────────────

    /** A heartbeat from another object of this pool. O(P) for P objects. */
    async coordBeat(input: Beat): Promise<BeatReply> {
      if (this.inst) this.inst.beatsIn += 1;
      return this.hosted().beat(input);
    }

    async coordLeave(pool: string, slot: number, epoch?: number): Promise<boolean> {
      return this.hosted().leave(pool, slot, epoch);
    }

    async coordStats(): Promise<Omit<CoordinatorStats, 'placement'>> {
      return this.hosted().stats();
    }

    private resolveUri(uri: string | undefined): string {
      const value = uri ?? this.vars[uriVar];
      if (typeof value !== 'string' || !value) throw Object.assign(new Error(`no connection string: pass uri to mongoEdge() or set ${uriVar}`), { name: 'MongoEdgeConfigError' });
      return value;
    }

    /** This object's load, plus object 0's view of the others while it is fresh. Sends a heartbeat when due. */
    private load(rt: Runtime | null): WireLoad {
      if (!rt) return { active: 0, limit: 1, queueMs: 0 };
      const out: WireLoad = loadOf(rt);
      if (this.me) {
        if (coordOpts) this.beat(rt, this.me);
        const age = Date.now() - rt.peers.readAt;
        if (rt.peers.peers.length && age <= peersFreshMs) out.peers = rt.peers.peers.map(([slot, ratio, a]) => [slot, ratio, a + age]);
      }
      return out;
    }

    private fail(error: unknown, rt: Runtime | null): { ok: false; busy: true; reason: string; retryAfterMs: number; load: WireLoad } | { ok: false; busy: false; error: ReturnType<typeof toWire>; load: WireLoad } {
      if (error instanceof OverloadError) return { ok: false, busy: true, reason: error.reason, retryAfterMs: error.retryAfterMs, load: this.load(rt) };
      return { ok: false, busy: false, error: toWire(error, codec.encode), load: this.load(rt) };
    }

    /** Common entry: version, cluster, deadline. Returns the runtime, or a reply to send at once. */
    private enter(request: { v: number; uri?: string | undefined; budgetMs?: number | undefined; db?: string | undefined; from?: { pool: string; slot: number; base?: string | undefined; cells?: number | undefined } | undefined }): { rt: Runtime } | { reply: ReturnType<MongoPoolObject['fail']> } {
      if (!request || typeof request.v !== 'number' || request.v < MIN_PROTOCOL_VERSION || request.v > PROTOCOL_VERSION) {
        return { reply: { ok: false, busy: false, error: { name: 'MongoEdgeProtocolError', message: `protocol ${String(request?.v)} is not between ${MIN_PROTOCOL_VERSION} and ${PROTOCOL_VERSION}: deploy the Worker and the pool object together` }, load: this.load(null) } };
      }
      let rt: Runtime;
      try {
        rt = runtimeFor(this.runtimes, this.resolveUri(request.uri), this.vars, (closed) => this.left(closed));
      } catch (error) {
        return { reply: this.fail(error, null) };
      }
      const from = request.from;
      // The budget split comes from POOL_CELLS here; a Worker using another cell count would make the
      // cells together pass POOL_MAX_CONNECTIONS, so it is refused, loudly, before anything runs.
      if (from && from.cells !== undefined && from.cells !== this.cells) {
        return { reply: { ok: false, busy: false, error: { name: 'MongoEdgeConfigError', message: `the Worker uses ${String(from.cells)} cells but the pool objects read POOL_CELLS=${this.cells}: pass ...readPoolConfig(env) to mongoEdge, or set POOL_CELLS for both` }, load: this.load(null) } };
      }
      if (from && typeof from.pool === 'string' && Number.isInteger(from.slot) && from.slot >= 0) this.me ??= { pool: from.pool, slot: from.slot, base: typeof from.base === 'string' && from.base ? from.base : null };
      if (!((request.budgetMs ?? 30_000) > 0)) return { reply: { ok: false, busy: true, reason: 'deadline passed', retryAfterMs: 0, load: this.load(rt) } };
      return { rt };
    }

    async execute(request: OpRequest): Promise<OpReply> {
      const inst = this.inst;
      if (!inst) return this.executeInner(request);
      const t0 = Date.now();
      inst.calls += 1;
      inst.lastCallAt = t0;
      this.sampleLag();
      const reply = await this.executeInner(request);
      const svc = Date.now() - t0;
      inst.svc.record(svc);
      if (reply.ok) {
        inst.ok += 1;
        inst.svcOk.record(svc);
      } else if (reply.busy) bump(inst.refused, reply.reason);
      else inst.failed += 1;
      const rt = this.runtimes.values().next().value as Runtime | undefined;
      if (rt && rt.host.active > inst.maxActive) inst.maxActive = rt.host.active;
      reply.load = { ...reply.load, svc };
      return reply;
    }

    private async executeInner(request: OpRequest): Promise<OpReply> {
      const entered = this.enter(request);
      if ('reply' in entered) return entered.reply;
      const { rt } = entered;
      const lane = request.lane ?? 'user';
      const wait = gateOptions(request);
      const deadline = Date.now() + (request.budgetMs ?? 30_000);
      try {
        const calls = request.calls;
        if (!Array.isArray(calls) || calls.length === 0) throw invalid('no operations');
        // Shape checks first (cheap, no payload decode), so an invalid request never opens a connection.
        // Admission and reservation in one synchronous step: refused here means nothing ran. Arguments
        // are decoded only once admitted: a refused call (49–63 % of delivered calls under overload in
        // E1) costs O(1) on the object's single event loop instead of a full EJSON/BSON parse.
        for (const call of calls) checkCall(call);
        const work = rt.host.tryRun(async (client) => {
          const parsed = calls.map(argsOf);
          if (calls.length === 1 && !request.transaction) return this.single(rt, client, request.db, calls[0] as OpCall, parsed[0] as unknown[], lane, wait, request.consolidate === true, deadline);
          return this.many(rt, client, request.db, calls, parsed, lane, wait, request.transaction === true, deadline);
        }, admitOptions(rt, request));
        if (!work) return { ok: false, busy: true, reason: 'object full', retryAfterMs: 1000, load: this.load(rt) };
        const data = await work;
        return { ok: true, data, load: this.load(rt) };
      } catch (error) {
        return this.fail(error, rt);
      }
    }

    /** One call: idempotency, consolidation and batching first, then the gate. Returns the encoded result. */
    private single(rt: Runtime, client: MongoClientLike, db: string, call: OpCall, args: unknown[], lane: string, wait: AcquireOptions, share: boolean, deadline: number): Promise<Payload> {
      if (call.idempotencyKey) return rt.gate.run(lane, () => idempotent(rt, client, db, call, args), wait);
      if (rt.finder && call.op === 'findOne') {
        const target = byIdTarget(call, args);
        if (target) return rt.finder.add(`${db}\0${call.coll}\0${lane}\0${payloadKey(codec.encode(target.projection))}`, { id: target.id });
      }
      if (rt.inserter && call.op === 'insertOne' && call.target !== 'db' && args.length === 1 && args[0] && typeof args[0] === 'object') {
        return rt.inserter.add(`${db}\0${call.coll}\0${lane}`, { doc: args[0] as Record<string, unknown> });
      }
      const run = (): Promise<Payload> => rt.gate.run(lane, async () => encodeResult(await perform(client, db, call, args, null, deadline)), wait);
      if (share && consolidate && isReadOnly([call], codec.decode)) {
        const chainKey = (call.chain ?? []).map(([m, a]) => `${m}:${payloadKey(a)}`).join('|');
        return rt.flights.run(`${db}\0${call.target ?? 'c'}\0${call.coll}\0${call.op}\0${lane}\0${payloadKey(call.args)}\0${chainKey}`, run);
      }
      return run();
    }

    /** Several calls in order, in one gate slot, optionally in one transaction. Stops at the first error. */
    private many(rt: Runtime, client: MongoClientLike, db: string, calls: OpCall[], parsed: unknown[][], lane: string, wait: AcquireOptions, transaction: boolean, deadline: number): Promise<Payload> {
      return rt.gate.run(
        lane,
        async () => {
          const results: unknown[] = [];
          if (!transaction) {
            for (let i = 0; i < calls.length; i += 1) {
              const call = calls[i] as OpCall;
              const args = parsed[i] as unknown[];
              // A keyed write runs at most once: in its own transaction, with its key.
              results.push(call.idempotencyKey ? codec.decode(await idempotent(rt, client, db, call, args)) : await perform(client, db, call, args, null, deadline));
            }
            return encodeResult(results);
          }
          if (typeof client.startSession !== 'function') throw invalid('this client does not support sessions');
          const session = client.startSession();
          try {
            await session.withTransaction(async () => {
              results.length = 0; // withTransaction may retry the whole callback
              for (let i = 0; i < calls.length; i += 1) results.push(await performKeyed(rt, client, db, calls[i] as OpCall, parsed[i] as unknown[], session, deadline));
            });
          } finally {
            await session.endSession();
          }
          return encodeResult(results);
        },
        wait
      );
    }

    /** Arms (or re-arms) an idle timeout for a held cursor or transaction. O(1). */
    private arm<T>(map: Map<string, Held<T>>, id: string, held: Held<T>, idleMs: number, onExpire: (h: Held<T>) => Promise<unknown>): void {
      if (held.timer) clearTimeout(held.timer);
      held.timer = setTimeout(() => {
        map.delete(id);
        void onExpire(held)
          .catch(() => undefined)
          .finally(held.release);
      }, idleMs);
    }

    // ── server-side cursors ───────────────────────────────────────────────────────────────────────

    /** Up to n documents, and fewer once the page reaches pageBytes (measured when bson is given). */
    private async readBatch(it: AsyncIterator<unknown>, n: number): Promise<{ docs: unknown[]; done: boolean }> {
      const docs: unknown[] = [];
      const size = typeof bson?.calculateObjectSize === 'function' ? bson.calculateObjectSize.bind(bson) : null;
      let bytes = 0;
      while (docs.length < n && bytes < pageBytes) {
        const step = await it.next();
        if (step.done) return { docs, done: true };
        docs.push(step.value);
        if (size && step.value && typeof step.value === 'object') bytes += size(step.value as Record<string, unknown>);
      }
      return { docs, done: false };
    }

    async cursorOpen(request: CursorOpenRequest): Promise<CursorReply> {
      const entered = this.enter(request);
      if ('reply' in entered) return entered.reply;
      const { rt } = entered;
      const lane = request.lane ?? 'user';
      const size = Math.max(1, Math.min(request.batchSize ?? 100, maxDocuments));
      try {
        const args = argsOf(request.call);
        const work = rt.host.tryRun(async (client) =>
          rt.gate.run(
            lane,
            async (): Promise<{ cursorId: string | null; docs: Payload }> => {
              const out = await invoke(client, request.db, request.call, args, null);
              if (!('cursor' in out)) return { cursorId: null, docs: encodeResult(Array.isArray(out.value) ? out.value : [out.value]) };
              const held: Held<HeldCursor> = { value: { cursor: out.cursor, it: out.cursor[Symbol.asyncIterator]() }, rt, lane, timer: null, release: rt.host.hold() };
              const first = await this.readBatch(held.value.it, size);
              if (first.done) {
                held.release();
                return { cursorId: null, docs: encodeResult(first.docs) };
              }
              const id = crypto.randomUUID();
              this.cursors.set(id, held);
              this.arm(this.cursors, id, held, cursorIdleMs, closeCursor);
              return { cursorId: id, docs: encodeResult(first.docs) };
            },
            gateOptions(request)
          ),
          admitOptions(rt, request)
        );
        if (!work) return { ok: false, busy: true, reason: 'object full', retryAfterMs: 1000, load: this.load(rt) };
        const { cursorId, docs } = await work;
        return { ok: true, cursorId, docs, load: this.load(rt) };
      } catch (error) {
        return this.fail(error, rt);
      }
    }

    async cursorNext(cursorId: string, batchSize = 100): Promise<CursorReply> {
      const held = this.cursors.get(cursorId);
      if (!held) return { ok: false, busy: false, error: { name: 'MongoEdgeCursorNotFound', message: `cursor ${cursorId} expired or was closed (idle longer than ${cursorIdleMs} ms?)` }, load: this.load(null) };
      const { rt } = held;
      try {
        this.arm(this.cursors, cursorId, held, cursorIdleMs, closeCursor);
        const n = Math.max(1, Math.min(batchSize, maxDocuments));
        const { docs, done } = await rt.host.run(() => rt.gate.run(held.lane, () => this.readBatch(held.value.it, n)));
        if (done) {
          this.cursors.delete(cursorId);
          if (held.timer) clearTimeout(held.timer);
          held.release();
        }
        return { ok: true, cursorId: done ? null : cursorId, docs: encodeResult(docs), load: this.load(rt) };
      } catch (error) {
        return this.fail(error, rt);
      }
    }

    async cursorClose(cursorId: string): Promise<boolean> {
      const held = this.cursors.get(cursorId);
      if (!held) return false;
      this.cursors.delete(cursorId);
      if (held.timer) clearTimeout(held.timer);
      try {
        await closeCursor(held);
      } finally {
        held.release();
      }
      return true;
    }

    // ── interactive transactions ──────────────────────────────────────────────────────────────────

    async txBegin(request: TxBeginRequest): Promise<TxReply> {
      const entered = this.enter(request);
      if ('reply' in entered) return entered.reply;
      const { rt } = entered;
      try {
        const work = rt.host.tryRun(async (client) => {
          if (typeof client.startSession !== 'function') throw invalid('this client does not support sessions');
          const session = client.startSession();
          if (typeof session.startTransaction !== 'function') throw invalid('this client does not support interactive transactions');
          session.startTransaction(request.options ? (codec.decode(request.options) as Record<string, unknown>) : undefined);
          const id = crypto.randomUUID();
          const held: Held<TxValue> = { value: { session, client, db: request.db }, rt, lane: request.lane ?? 'user', timer: null, release: rt.host.hold() };
          this.txs.set(id, held);
          this.arm(this.txs, id, held, transactionIdleMs, abortTx);
          return id;
        }, admitOptions(rt, request));
        if (!work) return { ok: false, busy: true, reason: 'object full', retryAfterMs: 1000, load: this.load(rt) };
        return { ok: true, txId: await work, load: this.load(rt) };
      } catch (error) {
        return this.fail(error, rt);
      }
    }

    async txExecute(txId: string, request: OpRequest): Promise<OpReply> {
      const held = this.txs.get(txId);
      if (!held) return { ok: false, busy: false, error: { name: 'MongoEdgeTransactionNotFound', message: `transaction ${txId} expired or ended`, errorLabels: ['TransientTransactionError'] }, load: this.load(null) };
      const { rt } = held;
      try {
        this.arm(this.txs, txId, held, transactionIdleMs, abortTx);
        const calls = request.calls;
        if (!Array.isArray(calls) || calls.length === 0) throw invalid('no operations');
        const parsed = calls.map(argsOf);
        // Inside a transaction a refusal would abort it, so calls queue instead (no admission check).
        const data = await rt.host.run(() =>
          rt.gate.run(
            held.lane,
            async () => {
              const results: unknown[] = [];
              const deadline = Date.now() + (request.budgetMs ?? 30_000);
              for (let i = 0; i < calls.length; i += 1) results.push(await performKeyed(rt, held.value.client, held.value.db, calls[i] as OpCall, parsed[i] as unknown[], held.value.session, deadline));
              return encodeResult(calls.length === 1 ? results[0] : results);
            },
            { timeoutMs: request.budgetMs ?? 30_000 }
          )
        );
        return { ok: true, data, load: this.load(rt) };
      } catch (error) {
        if (error instanceof OverloadError) return { ok: false, busy: false, error: { name: 'MongoEdgeTransactionBusy', message: error.message, errorLabels: ['TransientTransactionError'] }, load: this.load(rt) };
        return this.fail(error, rt);
      }
    }

    async txCommit(txId: string): Promise<OpReply> {
      const held = this.txs.get(txId);
      if (!held) return { ok: false, busy: false, error: { name: 'MongoEdgeTransactionNotFound', message: `transaction ${txId} expired or ended`, errorLabels: ['TransientTransactionError'] }, load: this.load(null) };
      const { rt } = held;
      try {
        await held.value.session.commitTransaction?.();
        this.endTx(txId, held);
        return { ok: true, data: codec.encode({ committed: true }), load: this.load(rt) };
      } catch (error) {
        // UnknownTransactionCommitResult: keep the session so the client can retry the commit.
        const e = error as { errorLabelSet?: Set<string>; errorLabels?: string[] };
        const labels = e.errorLabelSet ?? new Set(e.errorLabels ?? []);
        if (!labels.has('UnknownTransactionCommitResult')) this.endTx(txId, held);
        return this.fail(error, rt);
      }
    }

    async txAbort(txId: string): Promise<boolean> {
      const held = this.txs.get(txId);
      if (!held) return false;
      try {
        await held.value.session.abortTransaction?.();
      } catch {
        // already aborted by the server
      } finally {
        this.endTx(txId, held);
      }
      return true;
    }

    private endTx(txId: string, held: Held<TxValue>): void {
      this.txs.delete(txId);
      if (held.timer) clearTimeout(held.timer);
      void held.value.session.endSession().catch(() => undefined);
      held.release();
    }

    // ── warm-up and placement ─────────────────────────────────────────────────────────────────────

    /** Opens the connection ahead of need (the Worker calls it when this object is about to be needed). */
    async warm(uri?: string): Promise<{ ok: boolean; ms: number; error?: string }> {
      const started = Date.now();
      try {
        const rt = runtimeFor(this.runtimes, this.resolveUri(uri), this.vars, (closed) => this.left(closed));
        await rt.host.run(async () => undefined); // run() opens the client
        return { ok: true, ms: Date.now() - started };
      } catch (error) {
        return { ok: false, ms: Date.now() - started, error: String((error as Error)?.message ?? error) };
      }
    }

    /** Measures this object's distance to the cluster: connect time and best-of-three ping. */
    async probe(uri?: string): Promise<ProbeResult> {
      const colo = await whereAmI();
      let client: MongoClientLike | null = null;
      try {
        const t0 = Date.now();
        client = new MongoClient(this.resolveUri(uri), edgeClientOptions({ ...clientOptions, maxPoolSize: 1, appName: 'mongo-edge-pool-probe' }));
        await client.connect();
        const connectMs = Date.now() - t0;
        const admin = client.db('admin');
        let rttMs = Infinity;
        for (let i = 0; i < 3; i += 1) {
          const t = Date.now();
          await admin.command?.({ ping: 1 });
          rttMs = Math.min(rttMs, Date.now() - t);
        }
        return { ok: true, colo, connectMs, rttMs };
      } catch (error) {
        return { ok: false, colo, connectMs: -1, rttMs: -1, error: String((error as Error)?.message ?? error) };
      } finally {
        await client?.close().catch(() => undefined);
      }
    }

    async placementGet(): Promise<Placement | null> {
      return (await this.storage?.get<Placement>('placement')) ?? null;
    }

    /** One caller at a time probes; the others wait. A claim expires after `leaseMs`. */
    async placementClaim(token: string, leaseMs = 30_000): Promise<{ hint?: string | null; claimed?: boolean; wait?: boolean }> {
      const done = await this.placementGet();
      // A failed measurement (no region reached the cluster) is retried after an hour.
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

    async stats(): Promise<MongoObjectStats> {
      return {
        colo: await whereAmI(),
        clusters: [...this.runtimes].map(([uri, rt]) => ({
          cluster: fnv1a(uri).toString(36),
          active: rt.host.active,
          limit: rt.host.limit,
          maxPoolSize: rt.maxPoolSize,
          connection: rt.host.stats().connection,
          connections: { open: rt.socketsKnown ? busiestNode(rt.sockets) : null, limit: rt.gate.admission.limit, wanted: rt.gate.adaptive.wanted(), elastic: rt.elastic, refusals: rt.refusals, held: rt.gate.held(), connectionErrors: rt.gate.connectionErrors },
          gate: rt.gate.stats(),
          consolidated: rt.flights.stats().shared,
          batched: {
            batches: (rt.finder?.stats().batches ?? 0) + (rt.inserter?.stats().batches ?? 0),
            items: (rt.finder?.stats().items ?? 0) + (rt.inserter?.stats().items ?? 0),
          },
          cursors: [...this.cursors.values()].filter((c) => c.rt === rt).length,
          transactions: [...this.txs.values()].filter((t) => t.rt === rt).length,
          coordinator: coordOpts ? { granted: rt.coord.granted, degraded: rt.coord.failures > 0, error: rt.coord.lastError } : null,
        })),
        ...(this.table ? { pool: await this.table.stats() } : {}),
        ...(this.inst ? { instrument: { ...this.inst, svc: this.inst.svc.toJSON(), svcOk: this.inst.svcOk.toJSON(), lag: this.inst.lag.toJSON(), opens: [...this.runtimes.values()].reduce((n, rt) => n + rt.host.stats().connection.opens, 0) } } : {}),
      };
    }

    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path.endsWith('/stats')) return Response.json(await this.stats());
      if (path.endsWith('/health')) return Response.json(await this.warm());
      return new Response('not found', { status: 404 });
    }
  };
  return PoolObject as unknown as new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoObject;
}

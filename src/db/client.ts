/**
 * The Worker client: a MongoDB-shaped `db` whose queries run in the pool objects.
 *
 *   const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON }).db('shop');
 *   await db.collection<Item>('items').find({ inStock: true }).sort({ price: 1 }).limit(20);
 *   for await (const doc of db.collection('logs').find({ day })) { ... }     // streamed in pages
 *   await db.transaction(async (tx) => { ... await tx.collection('a').updateOne(...) ... });
 *
 * Every collection and database method of the driver works. The common ones are typed; any other
 * runs by name with `collection.run('method', ...args)` (or, in JavaScript, `collection.method(...)`).
 * Moving from the driver is a one-line change in how `db` is created.
 *
 * Per call, the client:
 *   1. resolves placement once (POOL_LOCATION, or 'auto': measure every region, keep the fastest)
 *   2. orders the pool objects: fill first, ramp at medium load, weighted round robin at saturation,
 *      rotation when every object is busy (see the overflow router)
 *   3. sends the call; a busy reply (nothing ran) moves it to the next object, within a retry budget
 *   4. for reads, hedges to another object after the recent p95, within a 5% budget
 *   5. passes its remaining time budget, so objects never start work the caller will not wait for
 *   6. learns each object's load, and through the coordinator every other object's, from the reply,
 *      and wakes the next object ahead of need in the background (waitUntil)
 *
 * Routing state lives per Worker isolate and per binding. Nothing on the request path waits for a
 * central service.
 */
import { TraceHistogram, bump } from '../core/trace.js';
import { createOverflowRouter, type OverflowRouter, type Load } from '../pool/router.js';
import type { NamespaceLike } from '../pool/pool.js';
import { LOCATION_HINTS } from '../pool/config.js';
import { LatencyHistogram } from '../core/histogram.js';
import type { RetryBudgetOptions } from '../core/retry-budget.js';
import { fnv1a } from '../admission/router.js';
import { ejsonCodec, bsonCodec, type BsonLike, type Codec } from './codec.js';
import { MongoEdgeBusyError, MongoEdgeError, MongoEdgeTimeoutError } from './errors.js';
import { PROTOCOL_VERSION, isReadOnly, type Busy, type Failed, type Op, type OpCall, type OpRequest, type Payload, type WireLoad } from './protocol.js';
import type { MongoObjectRpc, Placement, ProbeResult } from './object.js';

/** A document. */
export type Document = Record<string, unknown>;
/** A query filter: any MongoDB query document. Field names of T autocomplete; operators are free-form. */
export type Filter<T = Document> = { [K in keyof T]?: unknown } & Document;
/** An update document or pipeline. */
export type UpdateFilter = Document | Document[];
/**
 * Driver options for a method (projection, sort, upsert, arrayFilters, …). On a write, add
 * `idempotencyKey` to run it at most once: a retry with the same key returns the first result.
 */
export type Options = Document & { idempotencyKey?: string | undefined };

export interface InsertOneResult {
  acknowledged: boolean;
  insertedId: unknown;
}
export interface InsertManyResult {
  acknowledged: boolean;
  insertedCount: number;
  insertedIds: Record<number, unknown>;
}
export interface UpdateResult {
  acknowledged: boolean;
  matchedCount: number;
  modifiedCount: number;
  upsertedCount: number;
  upsertedId: unknown;
}
export interface DeleteResult {
  acknowledged: boolean;
  deletedCount: number;
}

/** The pool object stub as the client sees it. */
export type MongoObjectStub = MongoObjectRpc;

export interface HedgeOptions {
  /** Latency quantile after which a read is hedged. Default 0.95. */
  quantile?: number | undefined;
  /** Never hedge sooner than this, in ms. Default 20. */
  minMs?: number | undefined;
  /** Hedges allowed, as a fraction of reads. Default 0.05. */
  ratio?: number | undefined;
  /** Samples needed before hedging starts. Default 50. */
  warmupSamples?: number | undefined;
}

/** A Workers Analytics Engine dataset binding (anything with writeDataPoint). */
export interface AnalyticsLike {
  writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void;
}

export interface MongoEdgeOptions {
  /** The pool object binding, for example `env.MONGO_POOL`. Typed or untyped, both work. */
  pool: NamespaceLike<unknown>;
  /** The connection string, for example `env.MONGODB_URI`. Without it, objects read their own variable. */
  uri?: string | undefined;
  /** Most objects that may wake, per cell. Default 4. Accepts `...readPoolConfig(env)`. */
  size?: number | undefined;
  /**
   * Cells of `size` objects each (POOL_CELLS). Default 1. Each cell coordinates itself (its object 0)
   * and gets an equal share of POOL_MAX_CONNECTIONS; traffic fills cell 0 first and spills to the
   * next cell only when every object before it is busy, so a quiet app still wakes one object.
   * Cell 0's objects keep the names they had before cells existed.
   */
  cells?: number | undefined;
  /** Objects one call may try. Default 2. */
  maxAttempts?: number | undefined;
  /** Load at which an object counts as busy and is skipped. Default 0.85. */
  busyRatio?: number | undefined;
  /** How long a busy hint is trusted, in ms. Default 2000. */
  hintTtlMs?: number | undefined;
  /** Load at which new calls start spilling to the next object (ramp). Default 0.6. */
  rampRatio?: number | undefined;
  /**
   * Location hint for new objects, near your cluster (for example 'weur'), or 'auto': the first call
   * measures every region once (about a second) and the whole deployment keeps the fastest.
   */
  location?: string | undefined;
  /** Object names are `${prefix}-${cluster}-${i}`. Default 'mongo'. */
  prefix?: string | undefined;
  /** Time budget per call, in ms. Default 10000. */
  timeoutMs?: number | undefined;
  /** Admission lane for this client's calls. Default 'user'. */
  lane?: string | undefined;
  /**
   * Share identical concurrent reads in the object (single-flight). Default false: sharing across
   * callers is not read-your-writes across objects or isolates (v3 D10), so it is opt-in.
   */
  consolidate?: boolean | undefined;
  /** Hedged reads; false turns them off. Default on. */
  hedge?: HedgeOptions | false | undefined;
  /** Retry budget for overflow attempts. Default 10% of requests plus 10 per second. */
  retryBudget?: RetryBudgetOptions | false | undefined;
  /** `ctx.waitUntil`, so background work (warm-ups, hint sharing, cursor cleanup) outlives the response. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /** A Workers Analytics Engine dataset: one data point per call (latency, outcome, object). */
  analytics?: AnalyticsLike | undefined;
  /** Documents per page when iterating a cursor with `for await`. Default 100. */
  batchSize?: number | undefined;
  /** The driver's BSON (`import { BSON } from 'mongodb'`), so results use the driver's classes. */
  bson?: BsonLike | undefined;
  /** Must match the objects'. Default relaxed Extended JSON. */
  codec?: Codec | undefined;
  /**
   * When every object is full, wait in an object's bounded queue (until the deadline) instead of
   * failing at once. false fails with MongoEdgeBusyError as soon as the objects tried are full.
   * Default true.
   */
  waitWhenFull?: boolean | undefined;
  /**
   * The longest one attempt may wait in an object's queue, in ms, apart from `timeoutMs`. A call
   * that would wait longer is refused there (busy, nothing ran) and tries the next object or fails
   * fast with MongoEdgeBusyError (retry after). Default min(1000, timeoutMs ÷ 4).
   */
  queueMs?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
  /**
   * Experiment instrumentation: per-attempt round trip, the object's service time and their residual,
   * attempts per call, which object served, and Cloudflare overload errors per object, in stats().trace.
   */
  instrument?: boolean | undefined;
}

export interface MongoEdgeCounters {
  /** Calls sent (each hedge, cursor page or transaction step counts in its own counter, not here). */
  calls: number;
  /** Extra attempts on another object after a busy reply. */
  retries: number;
  /** Hedged reads sent. */
  hedges: number;
  /** Calls that failed because every object tried was busy, even after waiting. */
  busy: number;
  /** Calls that ran out of time. */
  timeouts: number;
  /** Calls that failed with a database or validation error. */
  errors: number;
  /** Warm-ups sent ahead of need, or by keepWarm. */
  warms: number;
  /** Attempts that queued on a full object instead of failing (every object was busy). */
  waits: number;
  /** Interactive transactions retried after a TransientTransactionError. */
  txRetries: number;
}

export interface MongoEdgeStats {
  /** Objects across every cell. */
  objects: number;
  /** Cells of `size` objects. */
  cells: number;
  /** The location hint in use (with 'auto', null until measured). */
  location: string | null;
  p50Ms: number;
  p95Ms: number;
  samples: number;
  counters: MongoEdgeCounters;
  /** With `instrument`: per-attempt timing and routing counters (experiment use). */
  trace?: Record<string, unknown>;
}

/** A cursor: chain methods, then `await` it (an array), call `toArray()`, or iterate with `for await`. */
export interface EdgeCursor<T> extends PromiseLike<T[]>, AsyncIterable<T> {
  sort(sort: Document | string | Array<[string, 1 | -1]>, direction?: 1 | -1): EdgeCursor<T>;
  limit(n: number): EdgeCursor<T>;
  skip(n: number): EdgeCursor<T>;
  project<P = T>(projection: Document): EdgeCursor<P>;
  hint(hint: Document | string): EdgeCursor<T>;
  collation(collation: Document): EdgeCursor<T>;
  comment(comment: unknown): EdgeCursor<T>;
  maxTimeMS(ms: number): EdgeCursor<T>;
  /** Documents per page when iterating (also passed to the server). */
  batchSize(n: number): EdgeCursor<T>;
  allowDiskUse(allow?: boolean): EdgeCursor<T>;
  min(min: Document): EdgeCursor<T>;
  max(max: Document): EdgeCursor<T>;
  /** Any other cursor method, by name (for example 'returnKey', 'showRecordId', 'readConcern'). */
  apply(method: string, ...args: unknown[]): EdgeCursor<T>;
  /** Transforms each document here in the Worker (functions cannot travel to the object). */
  map<U>(fn: (doc: T) => U): EdgeCursor<U>;
  /** Every document, in one round trip (capped at the object's maxDocuments). */
  toArray(): Promise<T[]>;
  /** The next document of the stream, or null at the end (as the driver's `next()`). */
  next(): Promise<T | null>;
  /** True when `next()` will return a document. */
  hasNext(): Promise<boolean>;
  /** Stops the stream and closes the server cursor. */
  close(): Promise<void>;
}

/** 'promise': cursors are thenable (`await cursor` is an array). 'driver': like the driver, not thenable. */
type CursorStyle = 'promise' | 'driver';
interface DbOptions {
  cursors?: CursorStyle | undefined;
}

/** One interactive transaction (internal: db.transaction() drives it). */
interface TransactionHandle {
  /** Collections and database methods whose calls run inside the transaction. */
  readonly tx: EdgeTransaction;
  /** False once committed or aborted. */
  readonly active: boolean;
  /** Commits; retries on UnknownTransactionCommitResult. */
  commit(): Promise<void>;
  /** Aborts; never throws. */
  abort(): Promise<void>;
}

/** Collection methods. Any other driver method runs with `run(name, ...args)`. */
export interface EdgeCollection<T extends object = Document> {
  readonly collectionName: string;
  findOne(filter?: Filter<T>, options?: Options): Promise<T | null>;
  find(filter?: Filter<T>, options?: Options): EdgeCursor<T>;
  aggregate<R extends object = Document>(pipeline: Document[], options?: Options): EdgeCursor<R>;
  countDocuments(filter?: Filter<T>, options?: Options): Promise<number>;
  estimatedDocumentCount(options?: Options): Promise<number>;
  distinct<V = unknown>(key: string, filter?: Filter<T>, options?: Options): Promise<V[]>;
  insertOne(doc: Partial<T> & Document, options?: Options): Promise<InsertOneResult>;
  insertMany(docs: Array<Partial<T> & Document>, options?: Options): Promise<InsertManyResult>;
  updateOne(filter: Filter<T>, update: UpdateFilter, options?: Options): Promise<UpdateResult>;
  updateMany(filter: Filter<T>, update: UpdateFilter, options?: Options): Promise<UpdateResult>;
  replaceOne(filter: Filter<T>, replacement: Partial<T> & Document, options?: Options): Promise<UpdateResult>;
  deleteOne(filter: Filter<T>, options?: Options): Promise<DeleteResult>;
  deleteMany(filter: Filter<T>, options?: Options): Promise<DeleteResult>;
  findOneAndUpdate(filter: Filter<T>, update: UpdateFilter, options?: Options): Promise<T | null>;
  findOneAndReplace(filter: Filter<T>, replacement: Partial<T> & Document, options?: Options): Promise<T | null>;
  findOneAndDelete(filter: Filter<T>, options?: Options): Promise<T | null>;
  bulkWrite(operations: Document[], options?: Options): Promise<Document>;
  createIndex(keys: Document | string, options?: Options): Promise<string>;
  createIndexes(specs: Document[], options?: Options): Promise<string[]>;
  dropIndex(name: string, options?: Options): Promise<Document>;
  dropIndexes(options?: Options): Promise<boolean>;
  listIndexes(options?: Options): EdgeCursor<Document>;
  indexes(options?: Options): Promise<Document[]>;
  indexExists(names: string | string[], options?: Options): Promise<boolean>;
  listSearchIndexes(name?: string, options?: Options): EdgeCursor<Document>;
  createSearchIndex(spec: Document): Promise<string>;
  dropSearchIndex(name: string): Promise<void>;
  rename(newName: string, options?: Options): Promise<{ name: string }>;
  drop(options?: Options): Promise<boolean>;
  options(options?: Options): Promise<Document>;
  /** Any driver collection method, by name. Methods not known to be reads count as writes. */
  run<R = unknown>(method: string, ...args: unknown[]): Promise<R>;
}

/** Database methods. Any other driver method runs with `run(name, ...args)`. */
export interface EdgeDbMethods {
  /** Runs a database command, for example `{ ping: 1 }` or `{ collStats: 'items' }`. */
  command(command: Document, options?: Options): Promise<Document>;
  /** A database-level aggregation (for example `$currentOp` on admin, or `$documents`). */
  aggregate<R extends object = Document>(pipeline: Document[], options?: Options): EdgeCursor<R>;
  listCollections(filter?: Document, options?: Options): EdgeCursor<Document>;
  createCollection(name: string, options?: Options): Promise<{ name: string }>;
  dropCollection(name: string, options?: Options): Promise<boolean>;
  renameCollection(from: string, to: string, options?: Options): Promise<{ name: string }>;
  stats(options?: Options): Promise<Document>;
  /** Any driver database method, by name. */
  run<R = unknown>(method: string, ...args: unknown[]): Promise<R>;
}

/** The collections of an interactive transaction: every call runs inside it, on one pool object. */
export interface EdgeTransaction extends EdgeDbMethods {
  collection<T extends object = Document>(name: string): EdgeCollection<T>;
}

export interface TransactionOptions {
  /** Retries of the whole callback on TransientTransactionError. Default 3. */
  maxRetries?: number | undefined;
  /** Driver transaction options: readConcern, writeConcern, readPreference, maxCommitTimeMS. */
  options?: Document | undefined;
}

/** One call for {@link EdgeDb.batch}. Build it with {@link EdgeDb.call}. */
export type BatchCall = OpCall;

export interface EdgeDb extends EdgeDbMethods {
  readonly databaseName: string;
  collection<T extends object = Document>(name: string): EdgeCollection<T>;
  /** Describes one collection call for {@link batch}, without running it. */
  call(collection: string, op: Op, ...args: unknown[]): BatchCall;
  /** Several calls in order in one round trip, optionally in one transaction. */
  batch(calls: BatchCall[], options?: { transaction?: boolean | undefined }): Promise<unknown[]>;
  /**
   * An interactive transaction: read, decide and write, pinned to one pool object. The callback is
   * retried on TransientTransactionError (keep it free of other side effects); the commit is retried
   * on UnknownTransactionCommitResult.
   */
  transaction<R>(fn: (tx: EdgeTransaction) => Promise<R>, options?: TransactionOptions): Promise<R>;
}

export interface MongoEdge {
  db(name: string): EdgeDb;
  /** Keeps the first `count` pool objects connected. Call it from a cron trigger (`scheduled`). */
  keepWarm(count?: number): Promise<Array<{ index: number; ok: boolean; ms: number }>>;
  /** The location in use. With 'auto', measures every region the first time (once per deployment). */
  placement(): Promise<string | null>;
  /** This isolate's view: latency percentiles and counters. O(B). */
  stats(): MongoEdgeStats;
}

interface ClientState {
  router: OverflowRouter;
  latency: LatencyHistogram;
  hedgeTokens: number;
  counters: MongoEdgeCounters;
  placement: Promise<string | undefined> | undefined;
  resolvedLocation: string | null;
  /** Identifies this client state when claiming the placement measurement. */
  token: string;
  /** Round robin position for calls that wait (every object full). */
  turn: number;
}

/** binding → client key → routing state. Per isolate; holds no I/O objects, so sharing it is legal. */
const states = new WeakMap<object, Map<string, ClientState>>();

/** Drops trailing undefined arguments, so `find(f)` and `find(f, undefined)` encode alike. */
/** Cloudflare refused the call because the object's input queue is full: it was never delivered. */
function isOverloaded(error: unknown): boolean {
  const e = error as { overloaded?: unknown; message?: unknown } | null;
  return !!e && (e.overloaded === true || /Durable Object is overloaded/.test(String(e.message ?? '')));
}

function trim(args: unknown[]): unknown[] {
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n -= 1;
  return n === args.length ? args : args.slice(0, n);
}

/** Takes `idempotencyKey` out of the last options argument, where the driver must not see it. */
function takeIdempotencyKey(args: unknown[]): { args: unknown[]; key: string | undefined } {
  const last = args[args.length - 1];
  if (!last || typeof last !== 'object' || Array.isArray(last) || !('idempotencyKey' in last)) return { args, key: undefined };
  const { idempotencyKey, ...rest } = last as { idempotencyKey?: unknown };
  const out = args.slice(0, -1);
  if (Object.keys(rest).length) out.push(rest);
  return { args: out, key: typeof idempotencyKey === 'string' && idempotencyKey ? idempotencyKey : undefined };
}

/** Never treated as a driver method by the dynamic proxies (await, JSON, inspection, frameworks). */
const NOT_METHODS = new Set(['then', 'catch', 'finally', 'toJSON', 'constructor', 'inspect', 'valueOf', 'toString', 'asymmetricMatch', '$$typeof', 'nodeType']);

/** JavaScript convenience: any other property name calls `call(name, args)`. */
function dynamic<T extends object>(target: T, call: (method: string, args: unknown[]) => unknown): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (typeof prop !== 'string' || prop in obj || NOT_METHODS.has(prop)) return Reflect.get(obj, prop, receiver);
      return (...args: unknown[]) => call(prop, args);
    },
  });
}

/** Methods whose result is a cursor. */
const CURSOR_OPS = new Set(['find', 'aggregate', 'listIndexes', 'listSearchIndexes', 'listCollections']);

/** A failed reply as an error. */
function replyError(reply: Busy | Failed, decode: (p: Payload) => unknown): MongoEdgeError {
  return reply.busy ? new MongoEdgeBusyError(`pool object busy (${reply.reason})`, reply.retryAfterMs, reply.reason) : MongoEdgeError.fromWire(reply.error, decode);
}

/**
 * Creates the edge client. Cheap: call it per request with `env`; routing state is reused across
 * requests in the same isolate.
 */
export function mongoEdge(options: MongoEdgeOptions): MongoEdge {
  const { pool, uri, size = 4, cells = 1, maxAttempts = 2, busyRatio, hintTtlMs, rampRatio, location, prefix = 'mongo', timeoutMs = 10_000, lane = 'user', consolidate = false, hedge = {}, retryBudget, waitUntil, analytics, batchSize = 100, bson, waitWhenFull = true, now = () => Date.now(), instrument = false } = options;
  // Time a call may queue in an object, apart from its deadline: overload becomes a quick refusal
  // instead of seconds of queueing (playground, v3 §0.4).
  const queueMs = Math.max(0, options.queueMs ?? Math.min(1000, Math.floor(timeoutMs / 4)));
  const waitQueue = waitWhenFull ? true : false;
  if (!pool || typeof pool.idFromName !== 'function') throw new TypeError('mongoEdge needs the pool object binding (for example env.MONGO_POOL)');
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  if (!Number.isInteger(cells) || cells < 1) throw new RangeError('cells must be a positive integer');
  // Objects are numbered across cells: index = cell × size + slot.
  const total = size * cells;
  if (location !== undefined && location !== 'auto' && !LOCATION_HINTS.includes(location)) throw new RangeError(`location must be 'auto' or one of ${LOCATION_HINTS.join(', ')}`);
  const codec = options.codec ?? (bson ? bsonCodec(bson) : ejsonCodec);
  const cluster = uri ? fnv1a(uri).toString(36) : 'env';

  let byKey = states.get(pool);
  if (!byKey) states.set(pool, (byKey = new Map()));
  const stateKey = `${prefix}:${cluster}:${size}:${cells}`;
  let state = byKey.get(stateKey);
  if (!state) {
    state = {
      router: createOverflowRouter({ size: total, ...(busyRatio !== undefined ? { busyRatio } : {}), ...(hintTtlMs !== undefined ? { hintTtlMs } : {}), ...(rampRatio !== undefined ? { rampRatio } : {}), ...(retryBudget !== undefined ? { retryBudget } : {}), now }),
      latency: new LatencyHistogram(),
      hedgeTokens: 0,
      counters: { calls: 0, retries: 0, hedges: 0, busy: 0, timeouts: 0, errors: 0, warms: 0, waits: 0, txRetries: 0 },
      placement: undefined,
      resolvedLocation: location && location !== 'auto' ? location : null,
      token: crypto.randomUUID(),
      turn: -1,
    };
    byKey.set(stateKey, state);
  }
  const st = state;
  /**
   * residual = client round trip − object service time: transit both ways, RPC serialization,
   * Cloudflare's own retries, the object's input queue and isolate scheduling. Not pure queueing.
   */
  const trace = instrument ? { offered: 0, calls: 0, rtt: new TraceHistogram(), rttOk: new TraceHistogram(), svc: new TraceHistogram(), residual: new TraceHistogram(), attempts: {} as Record<string, number>, served: {} as Record<string, number>, sentTo: {} as Record<string, number>, refusedBy: {} as Record<string, number>, overloadedAt: {} as Record<string, number>, waitAttempts: 0, spillAttempts: 0 } : null;
  const hedgeOpts = hedge === false ? null : { quantile: hedge.quantile ?? 0.95, minMs: hedge.minMs ?? 20, ratio: hedge.ratio ?? 0.05, warmupSamples: hedge.warmupSamples ?? 50 };
  const attempts = Math.max(1, Math.min(maxAttempts, total));

  /** Off the request path: never awaited by the caller, never throws, kept alive by waitUntil. */
  const background = (p: Promise<unknown>): void => {
    const safe = p.catch(() => undefined);
    waitUntil?.(safe);
  };
  const named = (name: string, hint?: string | null): MongoObjectStub => pool.get(pool.idFromName(name) as never, hint ? { locationHint: hint } : undefined) as MongoObjectStub;
  /** A cell's object-name base: cell 0 keeps the pre-cells names, so existing objects keep their state. */
  const cellBase = (cell: number): string => (cell === 0 ? `${prefix}-${cluster}` : `${prefix}-${cluster}-c${cell}`);
  /** Where object `index` lives: its cell's base and its slot in the cell. O(1). */
  const addressOf = (index: number): { pool: string; slot: number; base: string; cells: number } => ({ pool: prefix, slot: index % size, base: cellBase(Math.floor(index / size)), cells });
  const stubAt = (index: number): MongoObjectStub => {
    const a = addressOf(index);
    return named(`${a.base}-${a.slot}`, st.resolvedLocation);
  };

  async function withDeadline<T>(promise: Promise<T>, deadline: number, what = 'an answer'): Promise<T> {
    const left = deadline - now();
    if (left <= 0) throw new MongoEdgeTimeoutError(`no ${what} within ${timeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new MongoEdgeTimeoutError(`no ${what} within ${timeoutMs} ms`)), left)))]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ── placement: location 'auto' ─────────────────────────────────────────────────────────────────

  /** Probes every region in parallel through a probe object placed there; the lowest RTT wins. */
  async function probeAll(): Promise<Placement> {
    const results: Record<string, ProbeResult> = {};
    await Promise.all(
      LOCATION_HINTS.map(async (hint) => {
        try {
          results[hint] = await withDeadline(named(`${prefix}-${cluster}-probe-${hint}`, hint).probe(uri), now() + 20_000, 'probe answer');
        } catch (error) {
          results[hint] = { ok: false, colo: null, connectMs: -1, rttMs: -1, error: String((error as Error)?.message ?? error) };
        }
      })
    );
    return { hint: pickFastest(results), at: Date.now(), results };
  }

  /**
   * Resolves 'auto' once per deployment: one isolate wins the claim and measures, the others wait
   * for its answer in the registry object. Per isolate, concurrent callers share one promise.
   */
  async function resolvePlacement(): Promise<void> {
    if (location !== 'auto' || st.resolvedLocation) return;
    st.placement ??= (async () => {
      const registry = named(`${prefix}-${cluster}-registry`);
      for (let i = 0; i < 60; i += 1) {
        const c = await registry.placementClaim(st.token);
        if ('hint' in c) return c.hint ?? undefined;
        if (c.claimed) {
          const placed = await probeAll();
          await registry.placementSet(placed);
          return placed.hint ?? undefined;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return undefined;
    })().then(
      (hint) => {
        st.resolvedLocation = hint ?? null;
        if (!hint) st.placement = undefined; // nothing measured: Cloudflare places objects; try later
        return hint;
      },
      () => {
        st.placement = undefined;
        return undefined;
      }
    );
    await st.placement;
  }

  // ── sending ────────────────────────────────────────────────────────────────────────────────────

  function learn(index: number, load: WireLoad | undefined, busy: boolean): void {
    const seen = st.router.observeLoad(index, (load ?? null) as Load | null, busy);
    // Peers are the other objects of the same cell, by slot: shift them to this client's numbering.
    if (load?.peers?.length) {
      const first = index - (index % size);
      st.router.observePeers(first === 0 ? load.peers : load.peers.map(([slot, ratio, age]) => [first + slot, ratio, age] as [number, number, number]));
    }
    if (seen.warm !== null) {
      st.counters.warms += 1;
      background(stubAt(seen.warm).warm(uri));
    }
  }

  /**
   * Tries objects in `order` until one accepts. A busy reply (nothing ran) moves on, within the
   * retry budget; any other failure is thrown. O(attempts).
   */
  /**
   * Sends to objects until one accepts. Two phases:
   *   spill  calls marked not-waiting go to the objects in `order`; a full object refuses at once
   *          (nothing ran), and the call moves to the next, within the retry budget;
   *   wait   when every object tried is full (or every object is known busy), the call goes to the
   *          objects in round robin, marked `wait`: the object queues it (bounded) until its
   *          deadline. At most `attempts` waiting tries, so a saturated pool costs bounded calls.
   * Any non-busy failure is thrown. O(attempts).
   */
  async function attempt<R extends { ok: true; load: WireLoad }>(order: number[], sendTo: (stub: MongoObjectStub, budgetMs: number, from: { pool: string; slot: number; base: string }, wait: boolean) => Promise<R | Busy | Failed>, deadline: number, cancelled: { done: boolean }): Promise<{ reply: R; index: number }> {
    let lastBusy: Busy | null = null;
    const nextTurn = (): number => {
      st.turn = (st.turn + 1) % total;
      return st.turn;
    };
    let wait = waitQueue && order.length > 0 && st.router.snapshot().length >= total;
    let index = wait ? nextTurn() : (order[0] as number);
    let spilled = 0;
    let waited = 0;
    for (let sent = 0; ; sent += 1) {
      if (cancelled.done) throw new MongoEdgeTimeoutError('superseded by a faster answer');
      if (sent > 0) st.counters.retries += 1;
      if (wait) {
        st.counters.waits += 1;
        waited += 1;
      }
      let reply: R | Busy | Failed;
      const sentAt = now();
      if (trace) {
        bump(trace.sentTo, index);
        if (wait) trace.waitAttempts += 1;
        else if (sent > 0) trace.spillAttempts += 1;
      }
      try {
        reply = await withDeadline(sendTo(stubAt(index), deadline - now(), addressOf(index), wait), deadline);
      } catch (error) {
        // EXPERIMENTAL (v3 E2): Cloudflare's overloaded error is treated as a busy refusal and spilled.
        // The platform does not document that an overloaded call never ran.
        if (!isOverloaded(error)) throw error;
        if (trace) bump(trace.overloadedAt, index);
        reply = { ok: false, busy: true, reason: 'object overloaded', retryAfterMs: 100, load: { active: 1, limit: 1, queueMs: 0 } };
      }
      if (trace) {
        const rtt = now() - sentAt;
        trace.rtt.record(rtt);
        const svc = reply.load?.svc;
        if (typeof svc === 'number') {
          trace.svc.record(svc);
          trace.residual.record(rtt - svc);
        }
        if (reply.ok) {
          trace.rttOk.record(rtt);
          bump(trace.served, index);
          bump(trace.attempts, sent + 1);
          trace.calls += 1;
        } else if (reply.busy) bump(trace.refusedBy, `${index}:${reply.reason}`);
      }
      const busy = !reply.ok && reply.busy;
      learn(index, reply.load, busy);
      if (reply.ok) return { reply, index };
      if (!reply.busy) throw MongoEdgeError.fromWire(reply.error, codec.decode);
      lastBusy = reply;
      if (!wait) {
        spilled += 1;
        if (spilled < order.length && st.router.allowRetry()) {
          index = order[spilled] as number;
          continue;
        }
        if (!waitQueue) break;
        wait = true; // every object tried is full: queue on the next one in round robin
      } else if (waited >= attempts || deadline - now() <= 0) {
        break;
      }
      index = nextTurn();
    }
    throw new MongoEdgeBusyError(`every pool object tried was busy (${lastBusy?.reason ?? 'busy'})`, lastBusy?.retryAfterMs ?? 1000, lastBusy?.reason ?? 'busy');
  }

  function record(request: { db: string; calls?: OpCall[]; call?: OpCall }, started: number, outcome: string, index: number, hedged: boolean): void {
    if (!analytics) return;
    try {
      const c = request.calls?.[0] ?? request.call;
      const op = request.calls && request.calls.length > 1 ? 'batch' : String(c?.op ?? '');
      analytics.writeDataPoint({ indexes: [cluster], blobs: [request.db, c?.coll ?? '', op, outcome, index >= 0 ? `pool-${index}` : ''], doubles: [now() - started, hedged ? 1 : 0] });
    } catch {
      // metrics never break a request
    }
  }

  function countFailure(error: unknown): string {
    if (error instanceof MongoEdgeBusyError) {
      st.counters.busy += 1;
      return 'busy';
    }
    if (error instanceof MongoEdgeTimeoutError) {
      st.counters.timeouts += 1;
      return 'timeout';
    }
    st.counters.errors += 1;
    return 'error';
  }

  /** One request: placement, ordering, overflow, retry budget, and for reads a hedge. */
  async function send(request: OpRequest, readOnly: boolean): Promise<unknown> {
    await resolvePlacement();
    st.counters.calls += 1;
    if (trace) trace.offered += 1; // B4: attempts are reported per offered call, not only per accepted one
    st.router.onRequest();
    const started = now();
    const deadline = started + timeoutMs;
    const order = st.router.order();
    const exec = (stub: MongoObjectStub, budgetMs: number, from: { pool: string; slot: number }, wait: boolean) => stub.execute({ ...request, budgetMs, maxQueueMs: queueMs, from, ...(wait ? { wait } : {}) });
    let hedged = false;
    let index = -1;
    try {
      const canHedge = readOnly && !!hedgeOpts && order.length > 1;
      if (canHedge) st.hedgeTokens = Math.min(10, st.hedgeTokens + hedgeOpts.ratio);
      let result: { reply: { ok: true; data: Payload; load: WireLoad }; index: number };
      if (!canHedge || st.latency.count < hedgeOpts.warmupSamples) {
        result = await attempt(order.slice(0, attempts), exec, deadline, { done: false });
      } else {
        const hedgeAfter = Math.max(hedgeOpts.minMs, st.latency.quantile(hedgeOpts.quantile));
        const cancelled = { done: false };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // A race: the first answer wins; it fails only when every launched attempt failed.
          result = await new Promise((resolve, reject) => {
            let pending = 1;
            let firstError: unknown;
            const fail = (error: unknown): void => {
              firstError ??= error;
              pending -= 1;
              if (pending === 0) reject(firstError);
            };
            attempt(order.slice(0, attempts), exec, deadline, cancelled).then(resolve, fail);
            timer = setTimeout(() => {
              if (cancelled.done || st.hedgeTokens < 1) return;
              st.hedgeTokens -= 1;
              st.counters.hedges += 1;
              hedged = true;
              pending += 1;
              const rotated = order.slice(1).concat(order.slice(0, 1)).slice(0, attempts);
              attempt(rotated, exec, deadline, cancelled).then(resolve, fail);
            }, hedgeAfter);
          });
        } finally {
          cancelled.done = true;
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      index = result.index;
      if (readOnly) st.latency.record(now() - started);
      record(request, started, 'ok', index, hedged);
      return codec.decode(result.reply.data);
    } catch (error) {
      record(request, started, countFailure(error), index, hedged);
      throw error;
    }
  }

  const base = (dbName: string): { v: number; db: string; lane: string; uri?: string } => ({ v: PROTOCOL_VERSION, db: dbName, lane, ...(uri ? { uri } : {}) });

  function makeCall(target: 'collection' | 'db', coll: string, op: string, rawArgs: unknown[], chain?: ReadonlyArray<[string, unknown[]]>): OpCall {
    const { args, key } = takeIdempotencyKey(trim(rawArgs));
    const call: OpCall = { coll, op, args: codec.encode(args) };
    if (target === 'db') call.target = 'db';
    if (chain?.length) call.chain = chain.map(([m, a]) => [m, codec.encode(a)]);
    if (key) call.idempotencyKey = key;
    return call;
  }

  // ── cursors ────────────────────────────────────────────────────────────────────────────────────

  /** What a cursor needs to (re)build its call. */
  interface CursorSpec {
    dbName: string;
    target: 'collection' | 'db';
    coll: string;
    op: string;
    args: unknown[];
    chain: Array<[string, unknown[]]>;
  }

  /**
   * A lazy cursor. Chain methods record steps; nothing is sent until it is read. `toArray()` (or
   * `await`, in the default style) fetches every document in one round trip; `for await` and
   * `next()` stream server-side pages from the object that opened the cursor. In 'driver' style the
   * cursor is not thenable, exactly like the MongoDB driver's (what Mongoose expects).
   */
  function cursor<T>(dbName: string, target: 'collection' | 'db', coll: string, op: string, args: unknown[], exec: (call: OpCall) => Promise<unknown>, streaming: boolean, style: CursorStyle): EdgeCursor<T> {
    const spec: CursorSpec = { dbName, target, coll, op, args, chain: [] };
    const transforms: Array<(doc: unknown) => unknown> = [];
    let pageSize = batchSize;
    let iterator: AsyncIterator<unknown> | null = null;
    let peeked: IteratorResult<unknown> | null = null;
    const transform = (doc: unknown): unknown => {
      let d = doc;
      for (const f of transforms) d = f(d);
      return d;
    };
    const add = (method: string, a: unknown[]): EdgeCursor<T> => {
      if (iterator) throw new MongoEdgeError('this cursor has already started; chain methods before reading', { name: 'MongoEdgeCursorStarted' });
      spec.chain.push([method, trim(a)]);
      return self as unknown as EdgeCursor<T>;
    };
    const iterate = (): AsyncIterator<unknown> => (streaming ? pages(spec, pageSize, transform) : arrayIterator(self.toArray()));
    const step = async (): Promise<IteratorResult<unknown>> => {
      if (peeked) {
        const p = peeked;
        peeked = null;
        return p;
      }
      iterator ??= iterate();
      return iterator.next();
    };
    const self = {
      sort: (s: unknown, direction?: 1 | -1) => add('sort', [s, direction]),
      limit: (n: number) => add('limit', [n]),
      skip: (n: number) => add('skip', [n]),
      project: (p: Document) => add('project', [p]),
      hint: (h: unknown) => add('hint', [h]),
      collation: (c: Document) => add('collation', [c]),
      comment: (c: unknown) => add('comment', [c]),
      maxTimeMS: (ms: number) => add('maxTimeMS', [ms]),
      batchSize: (n: number) => {
        pageSize = Math.max(1, Math.floor(n));
        return add('batchSize', [n]);
      },
      allowDiskUse: (allow = true) => add('allowDiskUse', [allow]),
      min: (m: Document) => add('min', [m]),
      max: (m: Document) => add('max', [m]),
      apply: (method: string, ...a: unknown[]) => add(method, a),
      map: (fn: (doc: unknown) => unknown) => {
        transforms.push(fn);
        return self as unknown as EdgeCursor<T>;
      },
      toArray: async () => {
        const docs = (await exec(makeCall(target, coll, op, args, spec.chain))) as unknown[];
        return transforms.length ? docs.map(transform) : docs;
      },
      next: async () => {
        const r = await step();
        return r.done ? null : r.value;
      },
      hasNext: async () => {
        peeked ??= await step();
        return !peeked.done;
      },
      close: async () => {
        peeked = { done: true, value: undefined };
        await iterator?.return?.();
      },
      [Symbol.asyncIterator]: () => iterate(),
      ...(style === 'promise'
        ? {
            then(onFulfilled?: ((v: unknown[]) => unknown) | null, onRejected?: ((e: unknown) => unknown) | null) {
              return self.toArray().then(onFulfilled, onRejected);
            },
          }
        : {}),
    };
    return self as unknown as EdgeCursor<T>;
  }

  function arrayIterator(all: Promise<unknown[]>): AsyncIterator<unknown> {
    let items: unknown[] | null = null;
    let i = 0;
    return {
      async next() {
        items ??= await all;
        return i < items.length ? { value: items[i++], done: false } : { value: undefined, done: true };
      },
      async return() {
        items = [];
        return { value: undefined, done: true };
      },
    };
  }

  /**
   * The order a `find` streams in, when it is by `_id` alone (1 or -1), else null. Only such streams
   * can resume exactly after the object holding the cursor restarts. O(chain).
   */
  function idOrder(spec: CursorSpec): 1 | -1 | null {
    if (spec.op !== 'find' || spec.target !== 'collection') return null;
    const opts = (spec.args[1] ?? {}) as Document;
    let sort: unknown = opts['sort'];
    let projection: unknown = opts['projection'];
    for (const [m, a] of spec.chain) {
      if (m === 'sort') sort = typeof a[0] === 'string' ? { [a[0]]: a[1] ?? 1 } : a[0];
      if (m === 'project') projection = a[0];
    }
    if (projection && typeof projection === 'object' && ((projection as Document)['_id'] === 0 || (projection as Document)['_id'] === false)) return null;
    let entries: Array<[string, unknown]> = [];
    if (Array.isArray(sort)) entries = sort.map((e) => (Array.isArray(e) ? [String(e[0]), e[1] ?? 1] : [String(e), 1]));
    else if (typeof sort === 'string') entries = [[sort, 1]];
    else if (sort && typeof sort === 'object') entries = Object.entries(sort as Document);
    if (entries.length !== 1 || entries[0]?.[0] !== '_id') return null;
    const d = entries[0][1];
    return d === -1 || d === 'desc' || d === 'descending' ? -1 : 1;
  }

  /** The same find, continued after `lastId`: skip dropped, limit reduced by what was delivered. */
  function resumed(spec: CursorSpec, order: 1 | -1, lastId: unknown, delivered: number): OpCall | null {
    const [filter, opts] = spec.args as [Document | undefined, Document | undefined];
    const after = { _id: { [order === 1 ? '$gt' : '$lt']: lastId } };
    const nextOpts: Document = { ...(opts ?? {}) };
    delete nextOpts['skip'];
    if (typeof nextOpts['limit'] === 'number' && (nextOpts['limit'] as number) > 0) {
      const left = (nextOpts['limit'] as number) - delivered;
      if (left <= 0) return null;
      nextOpts['limit'] = left;
    }
    const chain: Array<[string, unknown[]]> = [];
    for (const [m, a] of spec.chain) {
      if (m === 'skip') continue;
      if (m === 'limit' && typeof a[0] === 'number' && a[0] > 0) {
        const left = a[0] - delivered;
        if (left <= 0) return null;
        chain.push([m, [left]]);
      } else chain.push([m, a]);
    }
    return makeCall('collection', spec.coll, 'find', [filter && Object.keys(filter).length ? { $and: [filter, after] } : after, nextOpts], chain);
  }

  /**
   * Streams a server-side cursor page by page. The first page comes with the open (one round trip);
   * later pages go to the object that holds the cursor. If that object restarts (a deploy, an
   * eviction) or the page times out, a stream sorted by `_id` reopens after the last `_id` it
   * delivered, on any object, so no document is lost or repeated; other streams fail with
   * MongoEdgeCursorLost. Breaking out of the loop closes the cursor. O(page) memory.
   */
  function pages(spec: CursorSpec, pageSize: number, transform: (d: unknown) => unknown): AsyncIterator<unknown> {
    const dbName = spec.dbName;
    let call: OpCall | null = makeCall(spec.target, spec.coll, spec.op, spec.args, spec.chain);
    const order = idOrder(spec);
    let buffer: unknown[] = [];
    let i = 0;
    let cursorId: string | null = null;
    let stub: MongoObjectStub | null = null;
    let open = false;
    let finished = false;
    let delivered = 0;
    let lastId: unknown;
    let resumes = 0;
    const openOn = async (c: OpCall): Promise<void> => {
      await resolvePlacement();
      st.counters.calls += 1;
      st.router.onRequest();
      const started = now();
      try {
        const { reply, index } = await attempt(st.router.order().slice(0, attempts), (s, budgetMs, from, wait) => s.cursorOpen({ ...base(dbName), call: c, batchSize: pageSize, budgetMs, maxQueueMs: queueMs, from, ...(wait ? { wait } : {}) }), now() + timeoutMs, { done: false });
        stub = stubAt(index);
        cursorId = reply.cursorId;
        buffer = codec.decode(reply.docs) as unknown[];
        record({ db: dbName, call: c }, started, 'ok', index, false);
      } catch (error) {
        record({ db: dbName, call: c }, started, countFailure(error), -1, false);
        throw error;
      }
    };
    const lost = (cause: unknown): MongoEdgeError => {
      const reason = cause instanceof Error ? cause.message : String(cause);
      return new MongoEdgeError(`the pool object holding this cursor is gone after ${delivered} documents (${reason}); a stream sorted by _id alone resumes by itself`, { name: 'MongoEdgeCursorLost', details: { delivered } });
    };
    return {
      async next() {
        while (i >= buffer.length) {
          if (finished) return { value: undefined, done: true };
          if (!open) {
            open = true;
            await openOn(call as OpCall);
          } else if (!cursorId) {
            finished = true;
            return { value: undefined, done: true };
          } else {
            let failure: unknown = null;
            try {
              const reply = await withDeadline((stub as MongoObjectStub).cursorNext(cursorId, pageSize), now() + timeoutMs, 'page');
              if (reply.ok) {
                cursorId = reply.cursorId;
                buffer = codec.decode(reply.docs) as unknown[];
              } else if (!reply.busy && reply.error.name === 'MongoEdgeCursorNotFound') failure = replyError(reply, codec.decode);
              else {
                cursorId = null;
                throw replyError(reply, codec.decode);
              }
            } catch (error) {
              // A Mongo error from the cursor itself is final; a lost object or a timed-out page is not.
              if (error instanceof MongoEdgeError && !(error instanceof MongoEdgeTimeoutError) && error.name !== 'MongoEdgeCursorNotFound') throw error;
              failure = error;
            }
            if (failure !== null) {
              cursorId = null;
              if (order === null || delivered === 0 || resumes >= 3) throw lost(failure);
              resumes += 1;
              call = resumed(spec, order, lastId, delivered);
              if (!call) {
                finished = true;
                return { value: undefined, done: true };
              }
              await openOn(call);
            }
          }
          i = 0;
          if (!cursorId && buffer.length === 0) finished = true;
        }
        const doc = buffer[i++];
        delivered += 1;
        if (order !== null && doc && typeof doc === 'object') lastId = (doc as Document)['_id'];
        return { value: transform(doc), done: false };
      },
      async return() {
        const id = cursorId;
        cursorId = null;
        buffer = [];
        finished = true;
        if (id && stub) background(stub.cursorClose(id));
        return { value: undefined, done: true };
      },
    };
  }

  // ── collections, databases, transactions ───────────────────────────────────────────────────────

  function collection<T extends object>(dbName: string, name: string, exec: (call: OpCall) => Promise<unknown>, streaming: boolean, style: CursorStyle = 'promise'): EdgeCollection<T> {
    if (typeof name !== 'string' || !name) throw new TypeError('collection() needs a collection name');
    const run = <R>(op: string, args: unknown[]): Promise<R> => exec(makeCall('collection', name, op, args)) as Promise<R>;
    const cur = <R>(op: string, args: unknown[]): EdgeCursor<R> => cursor<R>(dbName, 'collection', name, op, args, exec, streaming, style);
    const byName = (method: string, args: unknown[]): unknown => (CURSOR_OPS.has(method) ? cur(method, args) : run(method, args));
    const api: EdgeCollection<T> = {
      collectionName: name,
      findOne: (filter, opts) => run('findOne', [filter ?? {}, opts]),
      find: (filter, opts) => cur('find', [filter ?? {}, opts]),
      aggregate: (pipeline, opts) => cur('aggregate', [pipeline, opts]),
      countDocuments: (filter, opts) => run('countDocuments', [filter ?? {}, opts]),
      estimatedDocumentCount: (opts) => run('estimatedDocumentCount', [opts]),
      distinct: (key, filter, opts) => run('distinct', [key, filter ?? {}, opts]),
      insertOne: (doc, opts) => run('insertOne', [doc, opts]),
      insertMany: (docs, opts) => run('insertMany', [docs, opts]),
      updateOne: (f, u, opts) => run('updateOne', [f, u, opts]),
      updateMany: (f, u, opts) => run('updateMany', [f, u, opts]),
      replaceOne: (f, r, opts) => run('replaceOne', [f, r, opts]),
      deleteOne: (f, opts) => run('deleteOne', [f, opts]),
      deleteMany: (f, opts) => run('deleteMany', [f, opts]),
      findOneAndUpdate: (f, u, opts) => run('findOneAndUpdate', [f, u, opts]),
      findOneAndReplace: (f, r, opts) => run('findOneAndReplace', [f, r, opts]),
      findOneAndDelete: (f, opts) => run('findOneAndDelete', [f, opts]),
      bulkWrite: (ops, opts) => run('bulkWrite', [ops, opts]),
      createIndex: (keys, opts) => run('createIndex', [keys, opts]),
      createIndexes: (specs, opts) => run('createIndexes', [specs, opts]),
      dropIndex: (index, opts) => run('dropIndex', [index, opts]),
      dropIndexes: (opts) => run('dropIndexes', [opts]),
      listIndexes: (opts) => cur('listIndexes', [opts]),
      indexes: (opts) => run('indexes', [opts]),
      indexExists: (names, opts) => run('indexExists', [names, opts]),
      listSearchIndexes: (index, opts) => cur('listSearchIndexes', index === undefined ? [] : [index, opts]),
      createSearchIndex: (spec) => run('createSearchIndex', [spec]),
      dropSearchIndex: (index) => run('dropSearchIndex', [index]),
      rename: (newName, opts) => run('rename', [newName, opts]),
      drop: (opts) => run('drop', [opts]),
      options: (opts) => run('options', [opts]),
      run: (method, ...args) => byName(method, args) as Promise<never>,
    };
    return dynamic(api, byName);
  }

  function dbMethods(dbName: string, exec: (call: OpCall) => Promise<unknown>, streaming: boolean, style: CursorStyle = 'promise'): EdgeDbMethods {
    const run = <R>(op: string, args: unknown[]): Promise<R> => exec(makeCall('db', '', op, args)) as Promise<R>;
    const cur = <R>(op: string, args: unknown[]): EdgeCursor<R> => cursor<R>(dbName, 'db', '', op, args, exec, streaming, style);
    return {
      command: (command, opts) => run('command', [command, opts]),
      aggregate: (pipeline, opts) => cur('aggregate', [pipeline, opts]),
      listCollections: (filter, opts) => cur('listCollections', [filter ?? {}, opts]),
      createCollection: (name, opts) => run('createCollection', [name, opts]),
      dropCollection: (name, opts) => run('dropCollection', [name, opts]),
      renameCollection: (from, to, opts) => run('renameCollection', [from, to, opts]),
      stats: (opts) => run('stats', [opts]),
      run: (method, ...args) => (CURSOR_OPS.has(method) ? cur(method, args) : run(method, args)) as Promise<never>,
    };
  }

  function db(dbName: string, dbOptions: DbOptions = {}): EdgeDb {
    // Internal option: driver-style cursors are kept for libraries that await find() before toArray().
    if (typeof dbName !== 'string' || !dbName) throw new TypeError('db() needs a database name');
    const style: CursorStyle = dbOptions.cursors === 'driver' ? 'driver' : 'promise';
    const exec = (call: OpCall): Promise<unknown> => send({ ...base(dbName), consolidate, calls: [call] }, isReadOnly([call], codec.decode));
    const methods = dbMethods(dbName, exec, true, style);
    const api: EdgeDb = {
      ...methods,
      databaseName: dbName,
      collection: <T extends object = Document>(coll: string) => collection<T>(dbName, coll, exec, true, style),
      call: (coll, op, ...args) => makeCall('collection', coll, op, args),
      batch: (calls, { transaction: inTx = false } = {}) => send({ ...base(dbName), calls, transaction: inTx, consolidate: false }, !inTx && isReadOnly(calls, codec.decode)) as Promise<unknown[]>,
      transaction: (fn, opts) => transaction(dbName, fn, opts),
    };
    return dynamic(api, (method, args) => methods.run(method, ...args));
  }

  /**
   * Begins one interactive transaction on a pool object and returns its handle: the collections
   * (every call runs on that object, in the transaction), commit and abort. Round trips: 1 to
   * begin, 1 per call, 1 to commit. The object aborts it after transactionIdleMs without a call.
   */
  async function beginTransaction(dbName: string, txOptions?: Document, style: CursorStyle = 'promise'): Promise<TransactionHandle> {
    await resolvePlacement();
    st.counters.calls += 1;
    st.router.onRequest();
    const started = now();
    let began: { reply: { ok: true; txId: string; load: WireLoad }; index: number };
    try {
      began = await attempt(st.router.order().slice(0, attempts), (s, budgetMs, from, wait) => s.txBegin({ ...base(dbName), budgetMs, from, ...(wait ? { wait } : {}), ...(txOptions ? { options: codec.encode(txOptions) } : {}) }), started + timeoutMs, { done: false });
    } catch (error) {
      record({ db: dbName }, started, countFailure(error), -1, false);
      throw error;
    }
    const stub = stubAt(began.index);
    const txId = began.reply.txId;
    let ended = false;
    const exec = async (call: OpCall): Promise<unknown> => {
      if (ended) throw new MongoEdgeError('this transaction has ended', { name: 'MongoEdgeTransactionEnded' });
      const r = await withDeadline(stub.txExecute(txId, { ...base(dbName), calls: [call], budgetMs: timeoutMs }), now() + timeoutMs);
      learn(began.index, r.load, false);
      if (!r.ok) throw replyError(r, codec.decode);
      return codec.decode(r.data);
    };
    const tx: EdgeTransaction = {
      ...dbMethods(dbName, exec, false, style),
      collection: <T extends object = Document>(coll: string) => collection<T>(dbName, coll, exec, false, style),
    };
    return {
      tx,
      get active() {
        return !ended;
      },
      async commit() {
        if (ended) throw new MongoEdgeError('this transaction has ended', { name: 'MongoEdgeTransactionEnded' });
        for (let tries = 0; ; tries += 1) {
          const r = await withDeadline(stub.txCommit(txId), now() + timeoutMs, 'commit answer');
          if (r.ok) {
            ended = true;
            record({ db: dbName }, started, 'ok', began.index, false);
            return;
          }
          const error = replyError(r, codec.decode);
          // The commit may have applied: committing again is safe and tells us which.
          if (error.hasErrorLabel('UnknownTransactionCommitResult') && tries < 3) continue;
          throw error;
        }
      },
      async abort() {
        if (ended) return;
        ended = true;
        await stub.txAbort(txId).catch(() => false);
      },
    };
  }

  /** Runs `fn` in a transaction; retries it on TransientTransactionError, with a short backoff. */
  async function transaction<R>(dbName: string, fn: (tx: EdgeTransaction) => Promise<R>, { maxRetries = 3, options: txOptions }: TransactionOptions = {}): Promise<R> {
    if (typeof fn !== 'function') throw new TypeError('transaction() needs an async callback');
    for (let round = 0; ; round += 1) {
      const handle = await beginTransaction(dbName, txOptions);
      try {
        const result = await fn(handle.tx);
        await handle.commit();
        return result;
      } catch (error) {
        background(handle.abort());
        const transient = error instanceof MongoEdgeError && error.hasErrorLabel('TransientTransactionError');
        if (transient && round < maxRetries) {
          st.counters.txRetries += 1;
          await new Promise((r) => setTimeout(r, Math.min(1000, 10 * 2 ** round + Math.random() * 10)));
          continue;
        }
        throw error;
      }
    }
  }

  return {
    db,
    async keepWarm(count = 1) {
      await resolvePlacement();
      const n = Math.max(1, Math.min(Math.floor(count), total));
      return Promise.all(
        Array.from({ length: n }, async (_, index) => {
          st.counters.warms += 1;
          const r = await stubAt(index)
            .warm(uri)
            .catch((e: unknown) => ({ ok: false, ms: 0, error: String(e) }));
          return { index, ok: r.ok, ms: r.ms };
        })
      );
    },
    async placement() {
      await resolvePlacement();
      return st.resolvedLocation;
    },
    stats() {
      return {
        objects: total,
        cells,
        location: st.resolvedLocation,
        p50Ms: st.latency.quantile(0.5),
        p95Ms: st.latency.quantile(0.95),
        samples: st.latency.count,
        counters: { ...st.counters },
        ...(trace ? { trace: { ...trace, rtt: trace.rtt.toJSON(), rttOk: trace.rttOk.toJSON(), svc: trace.svc.toJSON(), residual: trace.residual.toJSON() } } : {}),
      };
    },
  };
}


/** The region with the lowest ping round trip; ties go to the faster connect. O(regions). */
export function pickFastest(results: Readonly<Record<string, ProbeResult>>): string | null {
  let best: string | null = null;
  let bestR: ProbeResult | null = null;
  for (const [hint, r] of Object.entries(results)) {
    if (!r.ok || !(r.rttMs >= 0)) continue;
    if (!bestR || r.rttMs < bestR.rttMs || (r.rttMs === bestR.rttMs && r.connectMs < bestR.connectMs)) {
      best = hint;
      bestR = r;
    }
  }
  return best;
}

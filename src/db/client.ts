/**
 * The Worker client: a MongoDB-shaped `db` whose queries run in the pool objects.
 *
 *   const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI }).db('shop');
 *   const item = await db.collection<Item>('items').findOne({ _id: id });
 *
 * Migrating from the driver is a one-line change: `new MongoClient(uri).db('shop')` becomes
 * `mongoEdge({ pool, uri }).db('shop')`. Collection methods keep their names, arguments and results,
 * with one difference: `find` and `aggregate` resolve to arrays (a cursor cannot cross the network),
 * capped at the object's `maxDocuments`.
 *
 * Per query, the client:
 *   1. orders the pool objects (pool-0 first, busy ones last)                         O(size)
 *   2. sends the query to the first; a busy reply (nothing ran) moves it to the next,
 *      within the retry budget (at most 10% extra load)                              O(attempts)
 *   3. for reads, sends a hedge to another object if no answer came within the
 *      recent p95 latency, within a 5% budget; the first answer wins                 O(B) for p95
 *   4. passes its remaining time budget, so objects never start work it will not wait for
 *   5. learns each object's load from the reply, and wakes the next object ahead of need
 *
 * Routing state lives per Worker isolate and per binding: no shared state, no extra requests.
 */
import { createOverflowRouter, type OverflowRouter, type Load } from '../pool/router.js';
import type { NamespaceLike } from '../pool/pool.js';
import { LatencyHistogram } from '../core/histogram.js';
import type { RetryBudgetOptions } from '../core/retry-budget.js';
import { fnv1a } from '../admission/router.js';
import { ejsonCodec, bsonCodec, type BsonLike, type Codec } from './codec.js';
import { MongoEdgeBusyError, MongoEdgeError, MongoEdgeTimeoutError } from './errors.js';
import { PROTOCOL_VERSION, isReadOnly, type Op, type OpCall, type OpReply, type OpRequest } from './protocol.js';
import type { MongoObjectRpc } from './object.js';

/** A document. */
export type Document = Record<string, unknown>;
/** A query filter: any MongoDB query document. Field names of T autocomplete; operators are free-form. */
export type Filter<T = Document> = { [K in keyof T]?: unknown } & Document;
/** An update document or pipeline. */
export type UpdateFilter = Document | Document[];
/** Driver options for a method (projection, sort, limit, upsert, …). */
export type Options = Document;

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

export interface MongoEdgeOptions {
  /**
   * The pool object binding, for example `env.MONGO_POOL`. Typed (`DurableObjectNamespace<MongoPool>`)
   * or not, both work.
   */
  pool: NamespaceLike<unknown>;
  /** The connection string, for example `env.MONGODB_URI`. Without it, objects read their own variable. */
  uri?: string | undefined;
  /** Most objects that may wake. Default 4. Accepts `...readPoolConfig(env)`. */
  size?: number | undefined;
  /** Objects one query may try. Default 2. */
  maxAttempts?: number | undefined;
  busyRatio?: number | undefined;
  hintTtlMs?: number | undefined;
  /** Location hint for new objects, near your cluster (for example 'weur'). */
  location?: string | undefined;
  /** Object names are `${prefix}-${cluster}-${i}`. Default 'mongo'. */
  prefix?: string | undefined;
  /** Time budget per query, in ms. Default 10000. */
  timeoutMs?: number | undefined;
  /** Admission lane for this client's queries. Default 'user'. */
  lane?: string | undefined;
  /** Share identical concurrent reads in the object. Default true. */
  consolidate?: boolean | undefined;
  /** Hedged reads; false turns them off. Default on. */
  hedge?: HedgeOptions | false | undefined;
  /** Retry budget for overflow attempts. Default 10% of requests plus 10 per second. */
  retryBudget?: RetryBudgetOptions | false | undefined;
  /** `ctx.waitUntil`, so warm-ups outlive the response. Optional. */
  waitUntil?: ((promise: Promise<unknown>) => void) | undefined;
  /**
   * The driver's BSON (`import { BSON } from 'mongodb'`), so results use the driver's classes and
   * `instanceof ObjectId` holds in Node.js too. Optional.
   */
  bson?: BsonLike | undefined;
  /** Must match the objects'. Default relaxed Extended JSON. */
  codec?: Codec | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export interface MongoEdgeStats {
  objects: number;
  p50Ms: number;
  p95Ms: number;
  samples: number;
  retries: { tokens: number };
}

export interface EdgeCollection<T extends object = Document> {
  readonly name: string;
  findOne(filter?: Filter<T>, options?: Options): Promise<T | null>;
  /** Resolves to an array (capped at the object's maxDocuments): pass limit, sort, skip, projection. */
  find(filter?: Filter<T>, options?: Options): Promise<T[]>;
  aggregate<R extends Document = Document>(pipeline: Document[], options?: Options): Promise<R[]>;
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
}

/** One call for {@link EdgeDb.batch}. Build it with {@link EdgeDb.call}. */
export type BatchCall = OpCall;

export interface EdgeDb {
  readonly name: string;
  collection<T extends object = Document>(name: string): EdgeCollection<T>;
  /** Describes one call for {@link batch}, without running it. */
  call(collection: string, op: Op, ...args: unknown[]): BatchCall;
  /**
   * Runs several calls in order in one round trip, optionally in one transaction. Resolves to their
   * results in order. Not hedged; retried on another object only if refused before running.
   */
  batch(calls: BatchCall[], options?: { transaction?: boolean | undefined }): Promise<unknown[]>;
}

export interface MongoEdge {
  db(name: string): EdgeDb;
  /** This isolate's view: latency percentiles, retry tokens. O(B). */
  stats(): MongoEdgeStats;
}

interface ClientState {
  router: OverflowRouter;
  latency: LatencyHistogram;
  hedges: { tokens: number; at: number };
}

const states = new WeakMap<object, Map<string, ClientState>>(); // binding → cluster → state, per isolate

/** Drops trailing undefined arguments, so `find(filter)` and `find(filter, undefined)` encode alike. */
function trim(args: unknown[]): unknown[] {
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n -= 1;
  return n === args.length ? args : args.slice(0, n);
}

/**
 * Creates the edge client. Cheap: call it per request with `env`; routing state is reused across
 * requests in the same isolate.
 */
export function mongoEdge(options: MongoEdgeOptions): MongoEdge {
  const { pool, uri, size = 4, maxAttempts = 2, busyRatio, hintTtlMs, location, prefix = 'mongo', timeoutMs = 10_000, lane = 'user', consolidate = true, hedge = {}, retryBudget, waitUntil, bson, now = () => Date.now() } = options;
  const codec = options.codec ?? (bson ? bsonCodec(bson) : ejsonCodec);
  if (!pool || typeof pool.idFromName !== 'function') throw new TypeError('mongoEdge needs the pool object binding (for example env.MONGO_POOL)');
  const cluster = uri ? fnv1a(uri).toString(36) : 'env';
  let byCluster = states.get(pool);
  if (!byCluster) states.set(pool, (byCluster = new Map()));
  const stateKey = `${cluster}:${size}`;
  let state = byCluster.get(stateKey);
  if (!state) {
    state = {
      router: createOverflowRouter({ size, ...(busyRatio !== undefined ? { busyRatio } : {}), ...(hintTtlMs !== undefined ? { hintTtlMs } : {}), ...(retryBudget !== undefined ? { retryBudget } : {}), now }),
      latency: new LatencyHistogram(),
      hedges: { tokens: 0, at: now() },
    };
    byCluster.set(stateKey, state);
  }
  const st = state;
  const hedgeOpts = hedge === false ? null : { quantile: hedge.quantile ?? 0.95, minMs: hedge.minMs ?? 20, ratio: hedge.ratio ?? 0.05, warmupSamples: hedge.warmupSamples ?? 50 };
  const attempts = Math.max(1, Math.min(maxAttempts, size));
  const locate = location ? { locationHint: location } : undefined;
  const stub = (index: number): MongoObjectStub => pool.get(pool.idFromName(`${prefix}-${cluster}-${index}`) as never, locate) as MongoObjectStub;

  function warm(index: number): void {
    const p = stub(index)
      .warm(uri)
      .catch(() => undefined);
    if (waitUntil) waitUntil(p);
  }

  /** A hedge token: reads deposit `ratio`, a hedge spends 1. O(1). */
  function takeHedge(): boolean {
    if (!hedgeOpts) return false;
    if (st.hedges.tokens >= 1) {
      st.hedges.tokens -= 1;
      return true;
    }
    return false;
  }

  async function withDeadline<T>(promise: Promise<T>, deadline: number): Promise<T> {
    const left = deadline - now();
    if (left <= 0) throw new MongoEdgeTimeoutError(`no answer within ${timeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new MongoEdgeTimeoutError(`no answer within ${timeoutMs} ms`)), left)))]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Tries objects in `order` until one runs the request. Throws busy, timeout, or the query's error. */
  async function chain(order: number[], request: OpRequest, deadline: number, cancelled: { done: boolean }): Promise<unknown> {
    let lastBusy: OpReply | null = null;
    for (let i = 0; i < order.length; i += 1) {
      if (cancelled.done) throw new MongoEdgeTimeoutError('superseded by a faster answer');
      const index = order[i] as number;
      const started = now();
      const reply = await withDeadline(stub(index).execute({ ...request, budgetMs: deadline - now() }), deadline);
      const busy = !reply.ok && reply.busy;
      const seen = st.router.observeLoad(index, reply.load as Load, busy);
      if (seen.warm !== null) warm(seen.warm);
      if (reply.ok) {
        st.latency.record(now() - started);
        return codec.decode(reply.data);
      }
      if (!reply.busy) throw MongoEdgeError.fromWire(reply.error, codec.decode);
      lastBusy = reply;
      if (i + 1 >= order.length || !st.router.allowRetry()) break;
    }
    const reason = lastBusy && !lastBusy.ok && lastBusy.busy ? lastBusy.reason : 'busy';
    const retryAfterMs = lastBusy && !lastBusy.ok && lastBusy.busy ? lastBusy.retryAfterMs : 1000;
    throw new MongoEdgeBusyError(`every pool object tried was busy (${reason})`, retryAfterMs, reason);
  }

  /** Sends a request: overflow, retry budget, and for reads a hedge after the recent p95. */
  async function send(request: OpRequest, readOnly: boolean): Promise<unknown> {
    st.router.onRequest();
    const deadline = now() + timeoutMs;
    const order = st.router.order();
    const primaryOrder = order.slice(0, attempts);
    if (!readOnly || !hedgeOpts || order.length < 2) return chain(primaryOrder, request, deadline, { done: false });

    st.hedges.tokens = Math.min(10, st.hedges.tokens + hedgeOpts.ratio);
    if (st.latency.count < hedgeOpts.warmupSamples) return chain(primaryOrder, request, deadline, { done: false });
    const hedgeAfter = Math.max(hedgeOpts.minMs, st.latency.quantile(hedgeOpts.quantile));
    const cancelled = { done: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A race: the first answer wins; it fails only when every launched attempt failed.
      return await new Promise<unknown>((resolve, reject) => {
        let pending = 1;
        let firstError: unknown;
        const fail = (error: unknown): void => {
          firstError ??= error;
          pending -= 1;
          if (pending === 0) reject(firstError);
        };
        chain(primaryOrder, request, deadline, cancelled).then(resolve, fail);
        timer = setTimeout(() => {
          if (cancelled.done || !takeHedge()) return;
          pending += 1;
          // The hedge starts at the next object, so it does not queue behind the slow one.
          const rotated = order.slice(1).concat(order.slice(0, 1)).slice(0, attempts);
          chain(rotated, request, deadline, cancelled).then(resolve, fail);
        }, hedgeAfter);
      });
    } finally {
      cancelled.done = true; // the losing chain stops before its next attempt
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function collection<T extends object>(dbName: string, name: string): EdgeCollection<T> {
    const run = (op: Op, args: unknown[]): Promise<unknown> => {
      const call: OpCall = { coll: name, op, args: codec.encode(trim(args)) };
      const request: OpRequest = { v: PROTOCOL_VERSION, db: dbName, calls: [call], lane, consolidate, ...(uri ? { uri } : {}) };
      return send(request, isReadOnly([call], codec.decode));
    };
    return {
      name,
      findOne: (filter, opts) => run('findOne', [filter ?? {}, opts]) as Promise<T | null>,
      find: (filter, opts) => run('find', [filter ?? {}, opts]) as Promise<T[]>,
      aggregate: <R extends Document>(pipeline: Document[], opts?: Options) => run('aggregate', [pipeline, opts]) as Promise<R[]>,
      countDocuments: (filter, opts) => run('countDocuments', [filter ?? {}, opts]) as Promise<number>,
      estimatedDocumentCount: (opts) => run('estimatedDocumentCount', [opts]) as Promise<number>,
      distinct: <V>(key: string, filter?: Filter<T>, opts?: Options) => run('distinct', [key, filter ?? {}, opts]) as Promise<V[]>,
      insertOne: (doc, opts) => run('insertOne', [doc, opts]) as Promise<InsertOneResult>,
      insertMany: (docs, opts) => run('insertMany', [docs, opts]) as Promise<InsertManyResult>,
      updateOne: (filter, update, opts) => run('updateOne', [filter, update, opts]) as Promise<UpdateResult>,
      updateMany: (filter, update, opts) => run('updateMany', [filter, update, opts]) as Promise<UpdateResult>,
      replaceOne: (filter, replacement, opts) => run('replaceOne', [filter, replacement, opts]) as Promise<UpdateResult>,
      deleteOne: (filter, opts) => run('deleteOne', [filter, opts]) as Promise<DeleteResult>,
      deleteMany: (filter, opts) => run('deleteMany', [filter, opts]) as Promise<DeleteResult>,
      findOneAndUpdate: (filter, update, opts) => run('findOneAndUpdate', [filter, update, opts]) as Promise<T | null>,
      findOneAndReplace: (filter, replacement, opts) => run('findOneAndReplace', [filter, replacement, opts]) as Promise<T | null>,
      findOneAndDelete: (filter, opts) => run('findOneAndDelete', [filter, opts]) as Promise<T | null>,
      bulkWrite: (operations, opts) => run('bulkWrite', [operations, opts]) as Promise<Document>,
    };
  }

  return {
    db(name: string): EdgeDb {
      if (typeof name !== 'string' || !name) throw new TypeError('db() needs a database name');
      return {
        name,
        collection: <T extends object = Document>(coll: string) => collection<T>(name, coll),
        call: (coll, op, ...args) => ({ coll, op, args: codec.encode(trim(args)) }),
        batch: async (calls, { transaction = false } = {}) => {
          const request: OpRequest = { v: PROTOCOL_VERSION, db: name, calls, transaction, lane, consolidate: false, ...(uri ? { uri } : {}) };
          return send(request, !transaction && isReadOnly(calls, codec.decode)) as Promise<unknown[]>;
        },
      };
    },
    stats() {
      return {
        objects: size,
        p50Ms: st.latency.quantile(0.5),
        p95Ms: st.latency.quantile(0.95),
        samples: st.latency.count,
        retries: { tokens: st.hedges.tokens },
      };
    },
  };
}

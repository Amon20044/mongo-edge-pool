/**
 * The pool object: a ready-made Durable Object class that owns the MongoDB client and runs the
 * queries the Worker client (`mongoEdge`) sends it.
 *
 *   execute(request)
 *     1. protocol check and validation          (unknown ops never reach the driver)
 *     2. object full?          → busy reply      (nothing ran: the Worker overflows to the next object)
 *     3. consolidation         identical reads in flight share one execution        O(k) key
 *     4. micro-batching        findOne({ _id }) → one find({ _id: { $in } })         opt-in
 *                              insertOne → one insertMany({ ordered: false })        opt-in
 *     5. gate                  priority lanes, adaptive limit (AIMD) sized to the socket pool, and
 *                              CoDel-style refusal while a standing queue exists → busy reply
 *     6. driver call           find/aggregate results capped at `maxDocuments`
 *     7. reply                 result + this object's load (active, limit, queue delay)
 *
 * Everything the class needs is injected: the Durable Object base class, the MongoClient class, and
 * where to read the connection string. MEP itself imports neither `cloudflare:workers` nor `mongodb`.
 */
import { createPoolHost, type PoolHost } from '../pool/host.js';
import { readPoolConfig } from '../pool/config.js';
import { planConnections } from '../pool/budget.js';
import { edgeClientOptions } from '../mongo.js';
import { Gate } from '../admission/gate.js';
import { OverloadError, type Lane } from '../admission/admission.js';
import { SingleFlight } from '../core/single-flight.js';
import { Batcher } from '../core/batcher.js';
import { fnv1a } from '../admission/router.js';
import { ejsonCodec, bsonCodec, type BsonLike, type Codec } from './codec.js';
import { toWire } from './errors.js';
import { PROTOCOL_VERSION, READ_OPS, WRITE_OPS, isReadOnly, type OpCall, type OpReply, type OpRequest, type WireLoad } from './protocol.js';

/** The parts of a MongoDB collection the object calls. The official driver's `Collection` fits. */
export interface CollectionLike {
  [method: string]: unknown;
}

/** The parts of a MongoDB database the object calls. */
export interface DbLike {
  collection(name: string): CollectionLike;
  command?(command: Record<string, unknown>): Promise<unknown>;
}

/** The parts of a client session used for transactions. */
export interface SessionLike {
  withTransaction<R>(fn: () => Promise<R>): Promise<unknown>;
  endSession(): Promise<void>;
}

/** The parts of a MongoClient the object uses. The official driver's `MongoClient` fits. */
export interface MongoClientLike {
  connect(): Promise<unknown>;
  close(): Promise<void>;
  db(name: string): DbLike;
  startSession?(): SessionLike;
}

/** A MongoClient constructor, such as `MongoClient` from `mongodb`. */
export type MongoClientClass = new (uri: string, options?: Record<string, unknown>) => MongoClientLike;

/** A Durable Object base class, such as `DurableObject` from `cloudflare:workers`. */
export type DurableObjectBaseClass = abstract new (ctx: never, env: never) => object;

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

export interface MongoObjectOptions<B extends DurableObjectBaseClass = DurableObjectBaseClass> {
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
  /** Largest number of documents a find or aggregate may return. Default 10000. */
  maxDocuments?: number | undefined;
  /** Share identical concurrent reads. Default true. */
  consolidate?: boolean | undefined;
  /** Micro-batching. Default off. */
  batch?: MicroBatchOptions | false | undefined;
  /** The driver's BSON (`import { BSON } from 'mongodb'`), so values use the driver's classes. Optional. */
  bson?: BsonLike | undefined;
  /** Encoding of arguments and results. Must match the client's. Default relaxed Extended JSON. */
  codec?: Codec | undefined;
}

export interface MongoObjectStats {
  clusters: Array<{
    cluster: string;
    active: number;
    limit: number;
    maxPoolSize: number;
    connection: { open: boolean; opens: number; closes: number };
    gate: ReturnType<Gate['stats']>;
    consolidated: number;
    batched: { batches: number; items: number };
  }>;
}

/** The RPC methods of a pool object, as the Worker client calls them. */
export interface MongoObjectRpc {
  execute(request: OpRequest): Promise<OpReply>;
  warm(uri?: string): Promise<{ ok: boolean; ms: number; error?: string }>;
}

export interface MongoObject extends MongoObjectRpc {
  stats(): Promise<MongoObjectStats>;
  fetch(request: Request): Promise<Response>;
}

/** Where `options` (the method's options argument) sits in each method's arguments. */
const OPTIONS_INDEX: Readonly<Record<string, number>> = {
  findOne: 1, find: 1, aggregate: 1, countDocuments: 1, estimatedDocumentCount: 0, distinct: 2,
  insertOne: 1, insertMany: 1, updateOne: 2, updateMany: 2, replaceOne: 2, deleteOne: 1, deleteMany: 1,
  findOneAndUpdate: 2, findOneAndReplace: 2, findOneAndDelete: 1, bulkWrite: 1,
};

interface Runtime {
  host: PoolHost<MongoClientLike>;
  gate: Gate;
  flights: SingleFlight<string>;
  finder: Batcher<{ id: unknown }, string> | null;
  inserter: Batcher<{ doc: Record<string, unknown> }, string> | null;
  maxPoolSize: number;
}

type Env = Record<string, unknown>;

/**
 * Returns the pool object class. Export it from your Worker and bind it as a Durable Object.
 *
 * ```ts
 * import { DurableObject } from 'cloudflare:workers';
 * import { MongoClient } from 'mongodb';
 * import { defineMongoObject } from 'mongo-edge-pool/db';
 *
 * // A real class: name it in Wrangler, type the binding as DurableObjectNamespace<MongoPool>,
 * // and add your own RPC methods if you like.
 * export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient }) {}
 * ```
 *
 * The returned class keeps the base class's instance type (for example Cloudflare's Durable Object
 * brand), so typed bindings and `wrangler types` work.
 */
export function defineMongoObject<B extends DurableObjectBaseClass>(options: MongoObjectOptions<B>): new (ctx: ConstructorParameters<B>[0], env: ConstructorParameters<B>[1]) => InstanceType<B> & MongoObject {
  const { base, MongoClient, uriVar = 'MONGODB_URI', clientOptions = {}, lanes, targetDelayMs = 10, maxDocuments = 10_000, consolidate = true, batch = false, bson } = options;
  const codec = options.codec ?? (bson ? bsonCodec(bson) : ejsonCodec);
  if (typeof MongoClient !== 'function') throw new TypeError('defineMongoObject needs the MongoClient class');
  const Base = base as unknown as new (ctx: unknown, env: unknown) => object;

  /**
   * One runtime (client, gate, batchers) per cluster per Durable Object instance, never per isolate:
   * Cloudflare ties sockets to the Durable Object that opened them, and another object in the same
   * isolate may not use them ("Cannot perform I/O on behalf of a different Durable Object").
   */
  function runtimeFor(runtimes: Map<string, Runtime>, uri: string, env: Env): Runtime {
    const existing = runtimes.get(uri);
    if (existing) return existing;
    const config = readPoolConfig(env);
    const requested = clientOptions['maxPoolSize'];
    const maxPoolSize = typeof requested === 'number' ? requested : config.maxConnections > 0 ? planConnections({ maxConnections: config.maxConnections, poolSize: config.size, replicaSetMembers: config.replicaSetMembers }).maxPoolSize : 8;
    const host = createPoolHost<MongoClientLike>({
      open: async () => {
        const client = new MongoClient(uri, edgeClientOptions({ ...clientOptions, maxPoolSize }));
        await client.connect();
        return client;
      },
      close: (client) => client.close(),
      idleMs: config.idleMs,
      maxInFlight: config.maxInFlight,
      timing: false,
    });
    // The gate admits as many operations as there are sockets, so nothing queues invisibly in the
    // driver; AIMD lowers that when the database slows down.
    const gate = new Gate({ ...(lanes ? { lanes } : {}), limit: { initial: maxPoolSize, min: 1, max: maxPoolSize }, targetDelayMs });
    const rt: Runtime = { host, gate, flights: new SingleFlight<string>(), finder: null, inserter: null, maxPoolSize };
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
  async function findByIds(rt: Runtime, key: string, items: Array<{ id: unknown }>): Promise<Array<string | Error>> {
    const [db, coll, lane, projectionText] = key.split('\0') as [string, string, string, string];
    const projection = codec.decode(projectionText) as Record<string, unknown> | null;
    const ids = items.map((i) => i.id);
    const docs = await rt.host.run((client) =>
      rt.gate.run(lane, async () => {
        const find = client.db(db).collection(coll)['find'] as (f: unknown, o?: unknown) => { toArray(): Promise<Array<Record<string, unknown>>> };
        return find.call(client.db(db).collection(coll), { _id: { $in: ids } }, projection ? { projection } : undefined).toArray();
      })
    );
    const byId = new Map<string, Record<string, unknown>>();
    for (const doc of docs) byId.set(codec.encode(doc['_id']), doc);
    return items.map((i) => codec.encode(byId.get(codec.encode(i.id)) ?? null));
  }

  /** One insertMany for many insertOne calls; a duplicate key fails only its own caller. */
  async function insertMany(rt: Runtime, key: string, items: Array<{ doc: Record<string, unknown> }>): Promise<Array<string | Error>> {
    const [db, coll, lane] = key.split('\0') as [string, string, string];
    const docs = items.map((i) => i.doc);
    const failed = new Map<number, Error>();
    await rt.host.run((client) =>
      rt.gate.run(lane, async () => {
        const collection = client.db(db).collection(coll);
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
    // The driver sets _id on each document it inserts.
    return items.map((i, index) => failed.get(index) ?? codec.encode({ acknowledged: true, insertedId: i.doc['_id'] }));
  }

  /** Runs one call on the driver. find and aggregate return arrays, capped at maxDocuments. */
  async function perform(client: MongoClientLike, db: string, call: OpCall, args: unknown[]): Promise<unknown> {
    const collection = client.db(db).collection(call.coll);
    const method = collection[call.op];
    if (typeof method !== 'function') throw Object.assign(new Error(`${call.op} is not available on this client`), { name: 'MongoEdgeUnsupported' });
    if (call.op === 'find' || call.op === 'aggregate') {
      const cursor = method.apply(collection, args) as AsyncIterable<unknown> & { close?(): Promise<void> };
      const out: unknown[] = [];
      for await (const doc of cursor) {
        if (out.length >= maxDocuments) {
          await cursor.close?.();
          throw Object.assign(new Error(`more than ${maxDocuments} documents; add a limit or paginate`), { name: 'MongoEdgeResultTooLarge' });
        }
        out.push(doc);
      }
      return out;
    }
    return method.apply(collection, args);
  }

  /** Decodes and validates one call's arguments. */
  function argsOf(call: OpCall): unknown[] {
    if (!READ_OPS.has(call.op) && !WRITE_OPS.has(call.op)) throw Object.assign(new Error(`unknown operation ${String(call.op)}`), { name: 'MongoEdgeInvalidRequest' });
    if (typeof call.coll !== 'string' || !call.coll) throw Object.assign(new Error('collection name required'), { name: 'MongoEdgeInvalidRequest' });
    const args = codec.decode(call.args);
    if (!Array.isArray(args)) throw Object.assign(new Error('arguments must be an array'), { name: 'MongoEdgeInvalidRequest' });
    return args;
  }

  /** findOne({ _id: value }) with at most a projection that keeps _id: eligible for batching. */
  function byIdTarget(args: unknown[]): { id: unknown; projection: unknown } | null {
    const [filter, opts] = args as [Record<string, unknown> | undefined, Record<string, unknown> | undefined];
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) return null;
    const keys = Object.keys(filter);
    if (keys.length !== 1 || keys[0] !== '_id') return null;
    const id = filter['_id'];
    if (id && typeof id === 'object' && Object.keys(id).some((k) => k.startsWith('$'))) return null; // an operator, not a value
    if (opts && Object.keys(opts).some((k) => k !== 'projection')) return null;
    const projection = opts?.['projection'] as Record<string, unknown> | undefined;
    if (projection && (projection['_id'] === 0 || projection['_id'] === false)) return null;
    return { id, projection: projection ?? null };
  }

  const PoolObject = class MongoPoolObject extends Base implements MongoObject {
    private readonly vars: Env;
    /** This object's clients, one per cluster. Never shared with another object. */
    private readonly runtimes = new Map<string, Runtime>();

    constructor(ctx: unknown, env: Env) {
      super(ctx, env);
      this.vars = env ?? {};
    }

    private resolveUri(uri: string | undefined): string {
      const value = uri ?? this.vars[uriVar];
      if (typeof value !== 'string' || !value) throw Object.assign(new Error(`no connection string: pass uri to mongoEdge() or set ${uriVar}`), { name: 'MongoEdgeConfigError' });
      return value;
    }

    async execute(request: OpRequest): Promise<OpReply> {
      const idle: WireLoad = { active: 0, limit: 1, queueMs: 0 };
      if (!request || request.v !== PROTOCOL_VERSION) {
        return { ok: false, busy: false, error: { name: 'MongoEdgeProtocolError', message: `protocol ${String(request?.v)} is not ${PROTOCOL_VERSION}: deploy the Worker and the pool object together` }, load: idle };
      }
      let rt: Runtime;
      try {
        rt = runtimeFor(this.runtimes, this.resolveUri(request.uri), this.vars);
      } catch (error) {
        return { ok: false, busy: false, error: toWire(error, codec.encode), load: idle };
      }
      const load = (): WireLoad => ({ active: rt.host.active, limit: rt.host.limit, queueMs: rt.gate.admission.queueDelayMs });
      const budgetMs = request.budgetMs ?? 30_000;
      if (!(budgetMs > 0)) return { ok: false, busy: true, reason: 'deadline passed', retryAfterMs: 0, load: load() };
      const lane = request.lane ?? 'user';
      try {
        const calls = request.calls;
        if (!Array.isArray(calls) || calls.length === 0) throw Object.assign(new Error('no operations'), { name: 'MongoEdgeInvalidRequest' });
        const parsed = calls.map(argsOf);
        // Admission and reservation in one synchronous step: refused here means nothing ran.
        const work = rt.host.tryRun(async (client) => {
          if (calls.length === 1 && !request.transaction) return this.single(rt, client, request.db, calls[0] as OpCall, parsed[0] as unknown[], lane, budgetMs, request.consolidate !== false);
          return this.many(rt, client, request.db, calls, parsed, lane, budgetMs, request.transaction === true);
        });
        if (!work) return { ok: false, busy: true, reason: 'object full', retryAfterMs: 1000, load: load() };
        const data = await work;
        return { ok: true, data, load: load() };
      } catch (error) {
        if (error instanceof OverloadError) return { ok: false, busy: true, reason: error.reason, retryAfterMs: error.retryAfterMs, load: load() };
        return { ok: false, busy: false, error: toWire(error, codec.encode), load: load() };
      }
    }

    /** One call: consolidation and batching first, then the gate. Returns the encoded result. */
    private single(rt: Runtime, client: MongoClientLike, db: string, call: OpCall, args: unknown[], lane: string, budgetMs: number, share: boolean): Promise<string> {
      if (rt.finder && call.op === 'findOne') {
        const target = byIdTarget(args);
        if (target) return rt.finder.add(`${db}\0${call.coll}\0${lane}\0${codec.encode(target.projection)}`, { id: target.id });
      }
      if (rt.inserter && call.op === 'insertOne' && args.length === 1 && args[0] && typeof args[0] === 'object') {
        return rt.inserter.add(`${db}\0${call.coll}\0${lane}`, { doc: args[0] as Record<string, unknown> });
      }
      const run = (): Promise<string> => rt.gate.run(lane, async () => codec.encode(await perform(client, db, call, args)), { timeoutMs: budgetMs });
      if (share && consolidate && isReadOnly([call], codec.decode)) return rt.flights.run(`${db}\0${call.coll}\0${call.op}\0${lane}\0${call.args}`, run);
      return run();
    }

    /** Several calls in order, in one gate slot, optionally in one transaction. Stops at the first error. */
    private many(rt: Runtime, client: MongoClientLike, db: string, calls: OpCall[], parsed: unknown[][], lane: string, budgetMs: number, transaction: boolean): Promise<string> {
      return rt.gate.run(
        lane,
        async () => {
          const results: unknown[] = [];
          if (!transaction) {
            for (let i = 0; i < calls.length; i += 1) results.push(await perform(client, db, calls[i] as OpCall, parsed[i] as unknown[]));
            return codec.encode(results);
          }
          if (typeof client.startSession !== 'function') throw Object.assign(new Error('this client does not support sessions'), { name: 'MongoEdgeUnsupported' });
          const session = client.startSession();
          try {
            await session.withTransaction(async () => {
              results.length = 0; // withTransaction may retry the whole callback
              for (let i = 0; i < calls.length; i += 1) {
                const call = calls[i] as OpCall;
                const args = [...(parsed[i] as unknown[])];
                const at = OPTIONS_INDEX[call.op] ?? args.length;
                args[at] = { ...((args[at] as Record<string, unknown> | undefined) ?? {}), session };
                results.push(await perform(client, db, call, args));
              }
            });
          } finally {
            await session.endSession();
          }
          return codec.encode(results);
        },
        { timeoutMs: budgetMs }
      );
    }

    /** Opens the connection ahead of need (the Worker calls it when this object is about to be needed). */
    async warm(uri?: string): Promise<{ ok: boolean; ms: number; error?: string }> {
      const started = Date.now();
      try {
        const rt = runtimeFor(this.runtimes, this.resolveUri(uri), this.vars);
        await rt.host.run(async () => undefined); // run() opens the client
        return { ok: true, ms: Date.now() - started };
      } catch (error) {
        return { ok: false, ms: Date.now() - started, error: String((error as Error)?.message ?? error) };
      }
    }

    async stats(): Promise<MongoObjectStats> {
      return {
        clusters: [...this.runtimes].map(([uri, rt]) => ({
          cluster: fnv1a(uri).toString(36),
          active: rt.host.active,
          limit: rt.host.limit,
          maxPoolSize: rt.maxPoolSize,
          connection: rt.host.stats().connection,
          gate: rt.gate.stats(),
          consolidated: rt.flights.stats().shared,
          batched: {
            batches: (rt.finder?.stats().batches ?? 0) + (rt.inserter?.stats().batches ?? 0),
            items: (rt.finder?.stats().items ?? 0) + (rt.inserter?.stats().items ?? 0),
          },
        })),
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

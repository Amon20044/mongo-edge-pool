// mongoEdgeHttp: MongoDB over HTTPS+BSON through mep-server (the self-hosted runtime, server/).
// Works wherever `fetch` exists: Cloudflare Workers, Node, Bun, Deno, Vercel, Lambda.
//
//   import { BSON } from 'mongodb';            // or 'bson'
//   import { mongoEdgeHttp } from 'mongo-edge-pool/http';
//   const edge = mongoEdgeHttp({ url: env.MEP_URL, token: env.MEP_TOKEN, bson: BSON });
//   const user = await edge.db('app').collection('users').findOne({ _id: id });
//
// Safety (v3 S1, D9): no automatic retries. A 503 means the server refused before running anything
// (MongoEdgeBusyError, with retryAfterMs). A write whose outcome is unknown (timeout or network
// failure after the request was sent) throws MongoEdgeAmbiguousWriteError: it may have run.
import { MongoEdgeError, MongoEdgeBusyError, MongoEdgeTimeoutError } from '../db/errors.js';

export type Document = Record<string, unknown>;

/** The BSON functions this client needs: pass `BSON` from 'mongodb' or the 'bson' package. */
export interface BsonSerializer {
  serialize(doc: Document): Uint8Array;
  deserialize(bytes: Uint8Array): Document;
}

export interface MongoEdgeHttpOptions {
  /** mep-server base URL, for example https://db.example.com. */
  url: string;
  /** Bearer token (MEP_TOKEN on the server). */
  token?: string | undefined;
  bson: BsonSerializer;
  /** Time budget per call, in ms; the server never starts work past it. Default 10000. */
  timeoutMs?: number | undefined;
  /** Longest a call may wait for admission on the server, in ms. Default: the server's MEP_QUEUE_MS. */
  queueMs?: number | undefined;
  /** fetch implementation (tests). Default globalThis.fetch. */
  fetch?: typeof fetch | undefined;
}

export interface FindOptions {
  sort?: Document | undefined;
  limit?: number | undefined;
  skip?: number | undefined;
  projection?: Document | undefined;
}

export interface HttpCollection<T extends Document = Document> {
  findOne(filter?: Document, options?: Pick<FindOptions, 'projection'>): Promise<T | null>;
  /** Returns the documents (at most `limit`, default 100, server cap 10,000). */
  find(filter?: Document, options?: FindOptions): Promise<T[]>;
  countDocuments(filter?: Document): Promise<number>;
  aggregate<R extends Document = Document>(pipeline: Document[]): Promise<R[]>;
  insertOne(doc: Document): Promise<{ acknowledged: boolean; insertedId: unknown }>;
  updateOne(filter: Document, update: Document): Promise<{ acknowledged: boolean; matchedCount: number; modifiedCount: number; upsertedId: unknown }>;
  deleteOne(filter: Document): Promise<{ acknowledged: boolean; deletedCount: number }>;
}

export interface MongoEdgeHttp {
  db(name: string): { collection<T extends Document = Document>(name: string): HttpCollection<T> };
  /** Calls made, ok, busy refusals, errors and ambiguous writes since creation. */
  stats(): { calls: number; ok: number; busy: number; errors: number; ambiguous: number };
}

const WRITES = new Set(['insertOne', 'updateOne', 'deleteOne']);
const PROTOCOL_VERSION = 1;

/** Thrown when a write may or may not have run (timeout or network failure after sending). Never retried. */
export class MongoEdgeAmbiguousWriteError extends MongoEdgeError {
  readonly ambiguous = true;
  constructor(message: string) {
    super(message, { name: 'MongoEdgeAmbiguousWriteError' });
  }
}

export function mongoEdgeHttp(options: MongoEdgeHttpOptions): MongoEdgeHttp {
  const { url, token, bson, timeoutMs = 10_000, queueMs } = options;
  if (!url) throw new TypeError('mongoEdgeHttp needs url');
  if (!bson || typeof bson.serialize !== 'function' || typeof bson.deserialize !== 'function') throw new TypeError('mongoEdgeHttp needs bson (BSON from "mongodb", or the "bson" package)');
  const doFetch = options.fetch ?? globalThis.fetch;
  const endpoint = `${url.replace(/\/+$/, '')}/v1/execute`;
  const counters = { calls: 0, ok: 0, busy: 0, errors: 0, ambiguous: 0 };

  async function call(db: string, coll: string, op: string, args: unknown[]): Promise<unknown> {
    counters.calls += 1;
    const body = bson.serialize({ v: PROTOCOL_VERSION, db, budgetMs: timeoutMs, ...(queueMs !== undefined ? { queueMs } : {}), calls: [{ coll, op, args }] });
    const write = WRITES.has(op);
    let res: Response;
    try {
      res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/bson', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = (error as { name?: string })?.name === 'TimeoutError';
      if (write) {
        counters.ambiguous += 1;
        throw new MongoEdgeAmbiguousWriteError(`${op} on ${db}.${coll}: ${timedOut ? `no answer within ${timeoutMs} ms` : 'the connection failed'} after the request was sent; it may have run`);
      }
      counters.errors += 1;
      if (timedOut) throw new MongoEdgeTimeoutError(`no answer within ${timeoutMs} ms`);
      throw new MongoEdgeError(`request to mep-server failed: ${String((error as Error)?.message ?? error)}`, { name: 'MongoEdgeNetworkError' });
    }
    let reply: Document;
    try {
      reply = bson.deserialize(new Uint8Array(await res.arrayBuffer()));
    } catch {
      counters.errors += 1;
      throw new MongoEdgeError(`mep-server answered ${res.status} without a BSON body`, { name: 'MongoEdgeProtocolError' });
    }
    if (reply['ok'] === true) {
      counters.ok += 1;
      return reply['data'];
    }
    if (reply['busy'] === true) {
      counters.busy += 1;
      const retryAfterMs = Number(reply['retryAfterMs'] ?? 1000);
      throw new MongoEdgeBusyError(`mep-server is busy (${String(reply['reason'] ?? 'busy')}); nothing ran`, retryAfterMs, String(reply['reason'] ?? 'busy'));
    }
    counters.errors += 1;
    const e = (reply['error'] ?? {}) as { name?: string; message?: string; code?: number; errorLabels?: string[] };
    throw new MongoEdgeError(e.message ?? `mep-server answered ${res.status}`, { name: e.name ?? 'MongoEdgeError', code: e.code, errorLabels: e.errorLabels ?? [] });
  }

  return {
    db(dbName: string) {
      return {
        collection<T extends Document = Document>(collName: string): HttpCollection<T> {
          const c = (op: string, args: unknown[]) => call(dbName, collName, op, args);
          return {
            findOne: (filter = {}, opts) => c('findOne', opts ? [filter, opts] : [filter]) as Promise<T | null>,
            find: (filter = {}, opts) => c('find', opts ? [filter, opts] : [filter]) as Promise<T[]>,
            countDocuments: async (filter = {}) => Number(await c('countDocuments', [filter])),
            aggregate: (pipeline) => c('aggregate', [pipeline]) as Promise<never[]>,
            insertOne: (doc) => c('insertOne', [doc]) as Promise<{ acknowledged: boolean; insertedId: unknown }>,
            updateOne: (filter, update) => c('updateOne', [filter, update]) as Promise<{ acknowledged: boolean; matchedCount: number; modifiedCount: number; upsertedId: unknown }>,
            deleteOne: (filter) => c('deleteOne', [filter]) as Promise<{ acknowledged: boolean; deletedCount: number }>,
          };
        },
      };
    },
    stats: () => ({ ...counters }),
  };
}

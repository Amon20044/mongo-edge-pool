/**
 * The wire protocol between the Worker client (`mongoEdge`) and the pool object
 * (`defineMongoObject`). Requests and replies are plain objects, so they cross Workers RPC as is;
 * query arguments and results are encoded by the codec (Extended JSON text by default, or BSON
 * bytes), so BSON types (ObjectId, Date, Decimal128, Long, Binary) arrive intact.
 *
 * Version 2. A pool object answers versions MIN_PROTOCOL_VERSION to PROTOCOL_VERSION and refuses
 * any other, so a deploy never mixes incompatible versions silently.
 */

export const PROTOCOL_VERSION = 2;

/**
 * The oldest request version a pool object still answers. Version 1 requests are a subset of
 * version 2 (no cursor chains, no db target), so an object of this release serves a Worker of the
 * previous one during a gradual deployment.
 */
export const MIN_PROTOCOL_VERSION = 1;

/** Reads with no side effects: safe to share (consolidate) and to send twice (hedge). */
export const READ_OPS: ReadonlySet<string> = new Set([
  'findOne',
  'find',
  'aggregate',
  'countDocuments',
  'estimatedDocumentCount',
  'distinct',
  'listIndexes',
  'indexes',
  'indexExists',
  'indexInformation',
  'listCollections',
  'listSearchIndexes',
]);

/** Well-known writes. Any method not in READ_OPS is treated as a write, which is the safe default. */
export const WRITE_OPS: ReadonlySet<string> = new Set([
  'insertOne',
  'insertMany',
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
  'findOneAndUpdate',
  'findOneAndReplace',
  'findOneAndDelete',
  'bulkWrite',
]);

/** Cursor methods a client may chain onto find or aggregate (functions cannot cross the network). */
export const CURSOR_METHODS: ReadonlySet<string> = new Set([
  'sort',
  'limit',
  'skip',
  'project',
  'hint',
  'collation',
  'comment',
  'maxTimeMS',
  'maxAwaitTimeMS',
  'batchSize',
  'min',
  'max',
  'returnKey',
  'showRecordId',
  'allowDiskUse',
  'addCursorFlag',
  'filter',
  'readConcern',
  'readPreference',
]);

export type ReadOp = 'findOne' | 'find' | 'aggregate' | 'countDocuments' | 'estimatedDocumentCount' | 'distinct';
export type WriteOp = 'insertOne' | 'insertMany' | 'updateOne' | 'updateMany' | 'replaceOne' | 'deleteOne' | 'deleteMany' | 'findOneAndUpdate' | 'findOneAndReplace' | 'findOneAndDelete' | 'bulkWrite';
/** Any driver method name: the well-known ones, or any other method of a collection or database. */
export type Op = ReadOp | WriteOp | (string & {});

/** Encoded payload: Extended JSON text, or BSON bytes with a binary codec. */
export type Payload = string | Uint8Array;

/** One driver call. */
export interface OpCall {
  /** 'collection' (default) or 'db' for database-level methods (command, listCollections, …). */
  target?: 'collection' | 'db' | undefined;
  /** The collection name (ignored for target 'db'). */
  coll: string;
  op: Op;
  /** The method's arguments, encoded with the codec. */
  args: Payload;
  /** Cursor methods to apply, in order: [method, encoded args]. */
  chain?: Array<[string, Payload]> | undefined;
  /** Run this write at most once per key (stored with the result for `idempotencyTtlSec`). */
  idempotencyKey?: string | undefined;
}

/** A request from the Worker to a pool object. */
export interface OpRequest {
  v: number;
  /** The connection string. Optional: without it the object reads its own environment variable. */
  uri?: string | undefined;
  db: string;
  /** One call, or several run in order in one round trip (optionally in a transaction). */
  calls: OpCall[];
  /** Run `calls` in one transaction. Default false. */
  transaction?: boolean | undefined;
  /** Admission lane. Default 'user'. */
  lane?: string | undefined;
  /** Time left before the caller gives up, in ms. Work that cannot start in time is not started. */
  budgetMs?: number | undefined;
  /** Allow identical concurrent reads to share one execution. Default true. */
  consolidate?: boolean | undefined;
  /**
   * The caller found every object full: queue (bounded by `budgetMs` and the object's waitQueue)
   * instead of refusing. Default false: refuse at once, so the caller spills to a free object.
   */
  wait?: boolean | undefined;
  /**
   * The longest this call may wait for admission in the object (its queue), in ms, apart from
   * `budgetMs`: past it the object refuses (busy, nothing ran) so the caller can go elsewhere or give
   * up, instead of spending its whole deadline in a queue. Default: `budgetMs`.
   */
  maxQueueMs?: number | undefined;
  /**
   * Which pool and slot the caller addressed, and `base`, the object-name prefix (`<prefix>-<cluster>`):
   * object `slot` is named `<base>-<slot>`, and object 0 (`<base>-0`) coordinates the pool.
   */
  /** Where the Worker addressed this request: pool name, slot in the cell, the cell's name base, and the cell count. */
  from?: { pool: string; slot: number; base?: string | undefined; cells?: number | undefined } | undefined;
}

/** Opens a server-side cursor and returns its first batch. */
export interface CursorOpenRequest extends Omit<OpRequest, 'calls' | 'transaction' | 'consolidate'> {
  call: OpCall;
  /** Documents per batch. Default 100. */
  batchSize?: number | undefined;
}

/** Interactive transaction steps. */
export interface TxBeginRequest extends Omit<OpRequest, 'calls' | 'transaction' | 'consolidate'> {
  /** Driver transaction options (readConcern, writeConcern, readPreference, maxCommitTimeMS). */
  options?: Payload | undefined;
}

/** An object's load, reported on every reply so routers can steer the next request. */
export interface WireLoad {
  active: number;
  limit: number;
  /** Smoothed queue delay, in ms. */
  queueMs: number;
  /**
   * The other objects of the pool as object 0 last reported them to this object:
   * [slot, load ratio, age in ms]. Lets every Worker isolate balance on the whole pool's load from
   * any reply, without extra requests. Absent when coordination is off or no heartbeat ran yet.
   */
  peers?: Array<[number, number, number]> | undefined;
  /** With `instrument`: ms from the object method's entry to its reply (I/O-separated wall time). */
  svc?: number | undefined;
}

/** A database error, flattened so it crosses RPC. */
export interface WireError {
  name: string;
  message: string;
  code?: number | string | undefined;
  codeName?: string | undefined;
  errorLabels?: string[] | undefined;
  /** Other serializable fields (keyValue, writeErrors, …), encoded. */
  details?: Payload | undefined;
}

export type Busy = { ok: false; busy: true; reason: string; retryAfterMs: number; load: WireLoad };
export type Failed = { ok: false; busy: false; error: WireError; load: WireLoad };

export type OpReply =
  /** Ran. `data` is the encoded result (an array of results for several calls). */
  | { ok: true; data: Payload; load: WireLoad }
  /** Refused before anything ran: safe to send to another object. */
  | Busy
  /** Ran, or was rejected as invalid, and failed. Not retried. */
  | Failed;

export type CursorReply = { ok: true; cursorId: string | null; docs: Payload; load: WireLoad } | Busy | Failed;
export type TxReply = { ok: true; txId: string; load: WireLoad } | Busy | Failed;

/** True when every call is a read without side effects (aggregate with $out or $merge is a write). */
export function isReadOnly(calls: readonly OpCall[], decode: (p: Payload) => unknown): boolean {
  for (const c of calls) {
    if (!READ_OPS.has(c.op) || c.idempotencyKey) return false;
    if (c.op === 'aggregate') {
      const [pipeline] = decode(c.args) as [unknown];
      if (Array.isArray(pipeline) && pipeline.some((stage) => stage && typeof stage === 'object' && ('$out' in stage || '$merge' in stage))) return false;
    }
  }
  return true;
}

/** A Map/consolidation key for a payload: exact for text and bytes. O(size). */
export function payloadKey(p: Payload): string {
  if (typeof p === 'string') return p;
  let out = 'b:';
  for (let i = 0; i < p.length; i += 8192) out += String.fromCharCode(...p.subarray(i, i + 8192));
  return out;
}

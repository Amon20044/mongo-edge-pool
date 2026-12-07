/**
 * The wire protocol between the Worker client (`mongoEdge`) and the pool object
 * (`defineMongoObject`). Requests and replies are plain objects, so they cross Workers RPC as is;
 * query arguments and results travel as Extended JSON strings so BSON types (ObjectId, Date,
 * Decimal128, Long, Binary) arrive intact.
 *
 * Version 1. A pool object refuses a request with a different `v`, so a deploy that changes the
 * protocol never mixes versions silently.
 */

export const PROTOCOL_VERSION = 1;

/** Reads: safe to share (consolidate) and to send twice (hedge). */
export const READ_OPS: ReadonlySet<string> = new Set(['findOne', 'find', 'aggregate', 'countDocuments', 'estimatedDocumentCount', 'distinct']);

/** Writes: never shared and never hedged; retried on another object only when refused before running. */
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

export type ReadOp = 'findOne' | 'find' | 'aggregate' | 'countDocuments' | 'estimatedDocumentCount' | 'distinct';
export type WriteOp = 'insertOne' | 'insertMany' | 'updateOne' | 'updateMany' | 'replaceOne' | 'deleteOne' | 'deleteMany' | 'findOneAndUpdate' | 'findOneAndReplace' | 'findOneAndDelete' | 'bulkWrite';
export type Op = ReadOp | WriteOp;

/** One collection operation. */
export interface OpCall {
  coll: string;
  op: Op;
  /** The method's arguments, encoded with the codec. */
  args: string;
}

/** A request from the Worker to a pool object. */
export interface OpRequest {
  v: number;
  /** The connection string. Optional: without it the object reads its own environment variable. */
  uri?: string | undefined;
  db: string;
  /** One operation, or several run in order in one round trip (optionally in a transaction). */
  calls: OpCall[];
  /** Run `calls` in one transaction. Default false. */
  transaction?: boolean | undefined;
  /** Admission lane. Default 'user'. */
  lane?: string | undefined;
  /** Time left before the caller gives up, in ms. Work that cannot start in time is not started. */
  budgetMs?: number | undefined;
  /** Allow identical concurrent reads to share one execution. Default true. */
  consolidate?: boolean | undefined;
}

/** An object's load, reported on every reply so routers can steer the next request. */
export interface WireLoad {
  active: number;
  limit: number;
  /** Smoothed queue delay, in ms. */
  queueMs: number;
}

/** A database error, flattened so it crosses RPC. */
export interface WireError {
  name: string;
  message: string;
  code?: number | string | undefined;
  codeName?: string | undefined;
  errorLabels?: string[] | undefined;
  /** Other enumerable, serializable fields (for example keyValue, writeErrors), encoded. */
  details?: string | undefined;
}

export type OpReply =
  /** Ran. `data` is the encoded result (an array of results for several calls). */
  | { ok: true; data: string; load: WireLoad }
  /** Refused before anything ran: safe to send to another object. */
  | { ok: false; busy: true; reason: string; retryAfterMs: number; load: WireLoad }
  /** Ran, or was rejected as invalid, and failed. Not retried. */
  | { ok: false; busy: false; error: WireError; load: WireLoad };

/** True when every call is a read without side effects (aggregate with $out or $merge is a write). */
export function isReadOnly(calls: readonly OpCall[], decode: (s: string) => unknown): boolean {
  for (const c of calls) {
    if (!READ_OPS.has(c.op)) return false;
    if (c.op === 'aggregate') {
      const [pipeline] = decode(c.args) as [unknown];
      if (Array.isArray(pipeline) && pipeline.some((stage) => stage && typeof stage === 'object' && ('$out' in stage || '$merge' in stage))) return false;
    }
  }
  return true;
}

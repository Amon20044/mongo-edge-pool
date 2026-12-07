/**
 * How query arguments and results are encoded between the Worker and the pool object.
 *
 * - Relaxed Extended JSON (default): text, readable in logs, BSON types preserved.
 * - BSON bytes (`bsonBinaryCodec`): the database's own format; faster to encode and smaller for
 *   large or binary-heavy documents. Uint8Array crosses Workers RPC without copying to text.
 *
 * Pass the driver's own BSON (`import { BSON } from 'mongodb'`) so decoded values are instances of
 * the driver's classes and `value instanceof ObjectId` holds.
 */
import { EJSON } from 'bson';
import type { Payload } from './protocol.js';

export interface Codec {
  encode(value: unknown): Payload;
  decode(payload: Payload): unknown;
}

/** The part of the `bson` package (or the driver's `BSON` export) the codecs need. */
export interface BsonLike {
  EJSON: {
    stringify(value: unknown, options?: { relaxed?: boolean }): string;
    parse(text: string, options?: { relaxed?: boolean }): unknown;
  };
  serialize?(doc: Record<string, unknown>): Uint8Array;
  deserialize?(bytes: Uint8Array, options?: Record<string, unknown>): Record<string, unknown>;
  /** BSON size of a document in bytes, used to keep cursor pages under the RPC limit. */
  calculateObjectSize?(doc: Record<string, unknown>): number;
}

/**
 * Relaxed Extended JSON over a given BSON implementation. In Node.js, `mongodb` loads bson's
 * CommonJS build while an ES module import loads its ES build: two ObjectId classes. Inside a
 * Workers bundle they usually resolve to one. O(size of the value).
 */
export function bsonCodec(bson: BsonLike): Codec {
  return {
    encode: (value) => bson.EJSON.stringify(value === undefined ? null : value, { relaxed: true }),
    decode: (payload) => bson.EJSON.parse(typeof payload === 'string' ? payload : new TextDecoder().decode(payload), { relaxed: true }),
  };
}

/**
 * BSON bytes: the value is wrapped as `{ v: value }` and serialized. Smaller and faster than text
 * for large documents; needs the driver's BSON (`serialize` and `deserialize`). O(size).
 */
export function bsonBinaryCodec(bson: BsonLike): Codec {
  if (typeof bson.serialize !== 'function' || typeof bson.deserialize !== 'function') throw new TypeError('bsonBinaryCodec needs BSON with serialize and deserialize (import { BSON } from "mongodb")');
  const serialize = bson.serialize.bind(bson);
  const deserialize = bson.deserialize.bind(bson);
  const text = bsonCodec(bson);
  return {
    encode: (value) => serialize({ v: value === undefined ? null : value }),
    decode: (payload) => (typeof payload === 'string' ? text.decode(payload) : deserialize(payload, { promoteValues: true })['v']),
  };
}

/** The default codec: relaxed Extended JSON from the `bson` package MEP imports. */
export const ejsonCodec: Codec = bsonCodec({ EJSON });

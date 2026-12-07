/**
 * How query arguments and results are encoded between the Worker and the pool object.
 *
 * The default is relaxed Extended JSON from the `bson` package (installed with the `mongodb`
 * driver): ObjectId, Date, Decimal128, Binary and the other BSON types survive the trip, and plain
 * numbers stay plain numbers. Inject your own codec to use something else.
 */
import { EJSON } from 'bson';

export interface Codec {
  encode(value: unknown): string;
  decode(text: string): unknown;
}

/** The part of the `bson` package (or the driver's `BSON` export) the codec needs. */
export interface BsonLike {
  EJSON: {
    stringify(value: unknown, options?: { relaxed?: boolean }): string;
    parse(text: string, options?: { relaxed?: boolean }): unknown;
  };
}

/**
 * A relaxed Extended JSON codec over a given BSON implementation. Pass the driver's own export,
 * `import { BSON } from 'mongodb'`, so decoded values are instances of the driver's classes and
 * `value instanceof ObjectId` holds. (In Node.js, `mongodb` loads bson's CommonJS build while an ES
 * module import loads its ES build: two separate ObjectId classes. Inside a Workers bundle they
 * usually resolve to one.) Encoding and decoding are O(size of the value).
 */
export function bsonCodec(bson: BsonLike): Codec {
  return {
    encode: (value) => bson.EJSON.stringify(value === undefined ? null : value, { relaxed: true }),
    decode: (text) => bson.EJSON.parse(text, { relaxed: true }),
  };
}

/** The default codec: relaxed Extended JSON from the `bson` package MEP imports. */
export const ejsonCodec: Codec = bsonCodec({ EJSON });

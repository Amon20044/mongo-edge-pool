// mongo-edge-pool/db: a MongoDB-shaped client for Workers whose queries run in a pool of Durable
// Objects that keep the connections warm. Everything is injected: the Durable Object base class,
// the MongoClient class, the binding and the connection string.
//
//   // Durable Object side
//   export const MongoPool = defineMongoObject({ base: DurableObject, MongoClient });
//
//   // Worker side
//   const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI }).db('shop');
//   await db.collection('items').findOne({ _id });

export { mongoEdge } from './client.js';
export type {
  MongoEdge,
  MongoEdgeOptions,
  MongoEdgeStats,
  EdgeDb,
  EdgeCollection,
  BatchCall,
  HedgeOptions,
  Document,
  Filter,
  UpdateFilter,
  Options,
  InsertOneResult,
  InsertManyResult,
  UpdateResult,
  DeleteResult,
  MongoObjectStub,
} from './client.js';
export { defineMongoObject } from './object.js';
export type { MongoObjectOptions, MongoObject, MongoObjectRpc, MongoObjectStats, MicroBatchOptions, MongoClientLike, MongoClientClass, DbLike, CollectionLike, SessionLike, DurableObjectBaseClass } from './object.js';
export { MongoEdgeError, MongoEdgeBusyError, MongoEdgeTimeoutError } from './errors.js';
export { ejsonCodec, bsonCodec } from './codec.js';
export type { Codec, BsonLike } from './codec.js';
export { PROTOCOL_VERSION, READ_OPS, WRITE_OPS } from './protocol.js';
export type { OpRequest, OpReply, OpCall, Op, ReadOp, WriteOp, WireLoad, WireError } from './protocol.js';

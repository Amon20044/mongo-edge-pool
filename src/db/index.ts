// mongo-edge-pool/db: a MongoDB-shaped client for Workers whose queries run in a pool of Durable
// Objects that keep the connections warm. Everything is injected: the Durable Object base class,
// the MongoClient class, the binding and the connection string.
//
//   // Durable Object side: the pool, and its coordinator (required)
//   export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}
//   export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}
//
//   // Worker side
//   const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON }).db('shop');
//   await db.collection('items').find({ inStock: true }).sort({ price: 1 }).limit(20);
//   for await (const doc of db.collection('logs').find()) { ... }
//   await db.transaction(async (tx) => { ... });

export { mongoEdge, pickFastest } from './client.js';
export type {
  MongoEdge,
  MongoEdgeOptions,
  MongoEdgeStats,
  MongoEdgeCounters,
  EdgeDb,
  EdgeDbMethods,
  EdgeCollection,
  EdgeCursor,
  EdgeTransaction,
  TransactionOptions,
  BatchCall,
  HedgeOptions,
  AnalyticsLike,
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
export type {
  MongoObjectOptions,
  MongoObject,
  MongoObjectRpc,
  MongoObjectStats,
  MicroBatchOptions,
  PoolBoardOptions,
  ProbeResult,
  Placement,
  MongoClientLike,
  MongoClientClass,
  DbLike,
  CollectionLike,
  SessionLike,
  DurableObjectBaseClass,
} from './object.js';
export { defineMongoCoordinator } from './coordinator.js';
export type { MongoCoordinator, MongoCoordinatorRpc, MongoCoordinatorOptions, Beat, BeatReply, CoordinatorRow, CoordinatorStats } from './coordinator.js';
export { MongoEdgeError, MongoEdgeBusyError, MongoEdgeTimeoutError } from './errors.js';
export { ejsonCodec, bsonCodec, bsonBinaryCodec } from './codec.js';
export type { Codec, BsonLike } from './codec.js';
export { PROTOCOL_VERSION, READ_OPS, WRITE_OPS, CURSOR_METHODS, isReadOnly } from './protocol.js';
export type { OpRequest, OpReply, OpCall, Op, ReadOp, WriteOp, WireLoad, WireError, Payload, CursorOpenRequest, CursorReply, TxBeginRequest, TxReply, Busy, Failed } from './protocol.js';

// The edge client and pool object against a real MongoDB server, through the official driver.
// Run: npm run test:integration
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, ObjectId, BSON } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { mongoEdge, defineMongoObject, defineMongoCoordinator, MongoEdgeError } from '../../dist/db/index.js';
import { coordinatorNamespace } from '../helpers.js';

let server;
test.before(async () => {
  server = await MongoMemoryServer.create();
});
test.after(async () => {
  await server?.stop();
});

/** One pool object per name, reached through structuredClone like Workers RPC. */
function namespace(objectOptions = {}) {
  const Pool = defineMongoObject({ base: class {}, MongoClient, bson: BSON, clientOptions: { waitQueueTimeoutMS: 60_000 }, ...objectOptions });
  const instances = new Map();
  const coord = coordinatorNamespace(defineMongoCoordinator);
  return {
    instances,
    idFromName: (name) => name,
    get(id) {
      if (!instances.has(id)) instances.set(id, new Pool({}, { POOL_IDLE_MS: '60000', MONGO_COORDINATOR: coord }));
      const obj = instances.get(id);
      return { execute: async (r) => structuredClone(await obj.execute(structuredClone(r))), warm: (uri) => obj.warm(uri) };
    },
  };
}

test('CRUD through the edge client against a real server, with BSON types intact', async () => {
  const pool = namespace();
  const db = mongoEdge({ pool, uri: server.getUri(), bson: BSON, hedge: false }).db('edge_it');
  const items = db.collection('items');
  const at = new Date('2026-05-06T07:08:09Z');
  const { insertedId } = await items.insertOne({ sku: 'pen', at, qty: 3 });
  assert.ok(insertedId instanceof ObjectId, 'with bson: BSON injected, values are the driver\'s ObjectId');
  const doc = await items.findOne({ _id: insertedId });
  assert.ok(doc.at instanceof Date && doc.at.getTime() === at.getTime());
  await items.insertMany([{ sku: 'ink', qty: 1 }, { sku: 'cap', qty: 9 }]);
  assert.equal(await items.countDocuments({}), 3);
  const sorted = await items.find({}, { sort: { qty: -1 }, projection: { _id: 0, sku: 1 } });
  assert.deepEqual(sorted.map((d) => d.sku), ['cap', 'pen', 'ink']);
  const totals = await items.aggregate([{ $group: { _id: null, qty: { $sum: '$qty' } } }]);
  assert.equal(totals[0].qty, 13);
  assert.equal((await items.updateOne({ sku: 'ink' }, { $inc: { qty: 4 } })).modifiedCount, 1);
  assert.equal((await items.findOneAndUpdate({ sku: 'cap' }, { $set: { qty: 0 } }, { returnDocument: 'after' })).qty, 0);
  assert.deepEqual((await items.distinct('sku')).sort(), ['cap', 'ink', 'pen']);
  assert.equal((await items.deleteMany({ qty: { $lt: 1 } })).deletedCount, 1);
  await assert.rejects(items.insertOne({ _id: insertedId }), (e) => e instanceof MongoEdgeError && e.code === 11000);
});

test('batched _id lookups and consolidated reads against a real server', async () => {
  const pool = namespace({ batch: { windowMs: 5 } });
  const items = mongoEdge({ pool, uri: server.getUri(), bson: BSON, hedge: false }).db('edge_it').collection('lookup');
  const { insertedIds } = await items.insertMany(Array.from({ length: 20 }, (_, i) => ({ n: i })));
  const ids = Object.values(insertedIds);
  const docs = await Promise.all(ids.map((_id) => items.findOne({ _id })));
  assert.deepEqual(docs.map((d) => d.n), ids.map((_, i) => i));
  const stats = await [...pool.instances.values()][0].stats();
  assert.ok(stats.clusters[0].batched.batches >= 1);
  assert.ok(stats.clusters[0].batched.items >= 20);
});

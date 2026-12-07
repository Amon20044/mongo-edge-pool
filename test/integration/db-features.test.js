// Cursors, interactive transactions, idempotency keys, dynamic methods, the pool board, automatic
// placement and overload, against a real MongoDB replica set through the official driver.
// Every request and reply crosses structuredClone, as Workers RPC does. Run: npm run test:integration
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, ObjectId, BSON } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { mongoEdge, defineMongoObject, defineMongoCoordinator, MongoEdgeError, MongoEdgeBusyError, bsonBinaryCodec } from '../../dist/db/index.js';
import { coordinatorNamespace } from '../helpers.js';

let rs;
let uri;
let direct;
test.before(async () => {
  rs = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  uri = rs.getUri();
  direct = new MongoClient(uri);
  await direct.connect();
});
test.after(async () => {
  await direct?.close();
  await rs?.stop();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Durable Object storage in memory. */
const memoryStorage = () => {
  const m = new Map();
  return { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
};

/**
 * A namespace of pool objects. Every RPC method is reached through structuredClone. Records the
 * location hint each name was first created with, and every call by method.
 */
function namespace({ env: envIn = {}, objectOptions = {}, coordinator = {} } = {}) {
  const coord = coordinatorNamespace(defineMongoCoordinator, coordinator);
  const env = { MONGO_COORDINATOR: coord, ...envIn };
  const Pool = defineMongoObject({ base: class {}, MongoClient, bson: BSON, clientOptions: { waitQueueTimeoutMS: 60_000 }, ...objectOptions });
  const instances = new Map();
  const hints = new Map();
  const calls = new Map();
  return {
    coord,
    instances,
    hints,
    calls,
    idFromName: (name) => name,
    get(id, opts) {
      if (!instances.has(id)) {
        hints.set(id, opts?.locationHint ?? null);
        instances.set(id, new Pool({ storage: memoryStorage() }, { POOL_IDLE_MS: '60000', ...env }));
      }
      const obj = instances.get(id);
      return new Proxy(
        {},
        {
          get: (_, method) =>
            method === 'then'
              ? undefined
              : async (...args) => {
                  calls.set(method, (calls.get(method) ?? 0) + 1);
                  return structuredClone(await obj[method](...structuredClone(args)));
                },
        }
      );
    },
  };
}
const client = (pool, extra = {}) => mongoEdge({ pool, uri, bson: BSON, hedge: false, ...extra });

test('cursor chain: sort, skip, limit, project, map, next', async () => {
  const db = client(namespace()).db('it_cursor');
  const c = db.collection('nums');
  await c.insertMany(Array.from({ length: 50 }, (_, i) => ({ n: i, odd: i % 2 === 1 })));
  const page = await c.find({ odd: true }).sort({ n: -1 }).skip(2).limit(3).project({ _id: 0, n: 1 });
  assert.deepEqual(page, [{ n: 45 }, { n: 43 }, { n: 41 }]);
  assert.deepEqual(await c.find({ n: { $lt: 3 } }).sort({ n: 1 }).map((d) => d.n * 10).toArray(), [0, 10, 20]);
  assert.equal((await c.find({}).sort({ n: -1 }).next()).n, 49);
  assert.equal(await c.find({ n: 999 }).next(), null);
  const agg = await c.aggregate([{ $match: { odd: false } }, { $count: 'evens' }]);
  assert.deepEqual(agg, [{ evens: 25 }]);
});

test('for await streams pages from one object, past maxDocuments, and closes on break', async () => {
  const pool = namespace({ objectOptions: { maxDocuments: 300 } });
  const c = client(pool, { batchSize: 100 }).db('it_stream').collection('rows');
  await c.insertMany(Array.from({ length: 1050 }, (_, i) => ({ i })));
  await assert.rejects(c.find({}).toArray(), (e) => e.name === 'MongoEdgeResultTooLarge', 'collecting is capped');
  let seen = 0;
  let last = -1;
  for await (const doc of c.find({}).sort({ i: 1 })) {
    assert.equal(doc.i, last + 1, 'in order, none missing or repeated');
    last = doc.i;
    seen += 1;
  }
  assert.equal(seen, 1050);
  assert.equal(pool.calls.get('cursorOpen'), 1);
  assert.equal(pool.calls.get('cursorNext'), 10, '1050 rows in pages of 100: open + 10 more');
  const obj = [...pool.instances.values()][0];
  assert.equal((await obj.stats()).clusters[0].cursors, 0, 'exhausted cursors are released');
  for await (const doc of c.find({}).batchSize(10)) if (doc.i >= 15) break;
  await sleep(20);
  assert.equal((await obj.stats()).clusters[0].cursors, 0, 'break closes the server cursor');
});

test('any driver method: db.command, listCollections, indexes, rename, run(), JS pass-through', async () => {
  const db = client(namespace()).db('it_dynamic');
  assert.equal((await db.command({ ping: 1 })).ok, 1);
  assert.deepEqual(await db.createCollection('a'), { name: 'a', namespace: 'it_dynamic.a' });
  const a = db.collection('a');
  assert.equal(await a.createIndex({ sku: 1 }, { unique: true }), 'sku_1');
  assert.equal(await a.indexExists('sku_1'), true);
  assert.deepEqual((await a.listIndexes()).map((i) => i.name).sort(), ['_id_', 'sku_1']);
  await a.insertOne({ sku: 'x' });
  await assert.rejects(a.insertOne({ sku: 'x' }), (e) => e instanceof MongoEdgeError && e.code === 11000 && e.details.keyValue?.sku === 'x');
  assert.equal(await a.run('estimatedDocumentCount'), 1);
  assert.equal(await a.isCapped(), false, 'untyped driver methods pass through by name');
  assert.deepEqual((await db.listCollections({ name: { $not: /^mep_/ } }, { nameOnly: true })).map((x) => x.name), ['a'], 'the pool board lives in mep_pool');
  assert.equal((await a.rename('b')).name, 'b');
  assert.equal(await db.dropCollection('b'), true);
  await assert.rejects(a.run('watch'), /change streams/);
});

test('interactive transaction: commits together, or not at all', async () => {
  const db = client(namespace()).db('it_tx');
  const acc = db.collection('accounts');
  await acc.insertMany([{ _id: 'alice', bal: 100 }, { _id: 'bob', bal: 0 }]);
  const moved = await db.transaction(async (tx) => {
    const a = tx.collection('accounts');
    const from = await a.findOne({ _id: 'alice' });
    if (from.bal < 30) throw new Error('insufficient');
    await a.updateOne({ _id: 'alice' }, { $inc: { bal: -30 } });
    await a.updateOne({ _id: 'bob' }, { $inc: { bal: 30 } });
    return 30;
  });
  assert.equal(moved, 30);
  assert.deepEqual((await acc.find({}).sort({ _id: 1 })).map((d) => d.bal), [70, 30]);
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.collection('accounts').updateOne({ _id: 'alice' }, { $inc: { bal: -70 } });
      throw new Error('changed my mind');
    }),
    /changed my mind/
  );
  assert.equal((await acc.findOne({ _id: 'alice' })).bal, 70, 'aborted: the write inside never applied');
});

test('interactive transactions under contention: 30 concurrent increments, none lost', async () => {
  const pool = namespace();
  const edge = client(pool);
  const db = edge.db('it_tx_load');
  await db.collection('counter').insertOne({ _id: 1, n: 0 });
  await Promise.all(
    Array.from({ length: 30 }, () =>
      db.transaction(
        async (tx) => {
          const c = tx.collection('counter');
          const cur = await c.findOne({ _id: 1 });
          await c.updateOne({ _id: 1 }, { $set: { n: cur.n + 1 } });
        },
        { maxRetries: 50 }
      )
    )
  );
  assert.equal((await db.collection('counter').findOne({ _id: 1 })).n, 30, 'read-modify-write is serialized by write conflicts and retries');
  assert.ok(edge.stats().counters.txRetries > 0, 'conflicts happened and were retried');
});

test('idempotency keys: a retried write runs once; 20 simultaneous retries too', async () => {
  const db = client(namespace()).db('it_idem');
  const orders = db.collection('orders');
  const first = await orders.insertOne({ item: 'pen' }, { idempotencyKey: 'order-1' });
  const again = await orders.insertOne({ item: 'pen' }, { idempotencyKey: 'order-1' });
  assert.ok(again.insertedId instanceof ObjectId && again.insertedId.equals(first.insertedId), 'the stored result comes back');
  assert.equal(await orders.countDocuments({}), 1);
  const results = await Promise.all(Array.from({ length: 20 }, () => orders.updateOne({ item: 'pen' }, { $inc: { qty: 1 } }, { idempotencyKey: 'bump-1' })));
  assert.equal((await orders.findOne({})).qty, 1, 'twenty sends, one increment');
  assert.ok(results.every((r) => r.modifiedCount === 1));
  const ttl = (await direct.db('it_idem').collection('mep_idempotency').indexes()).find((i) => i.expireAfterSeconds);
  assert.ok(ttl, 'keys expire through a TTL index');
});

test('BSON bytes codec on both sides: types intact, cursors stream', async () => {
  const codec = bsonBinaryCodec(BSON);
  const pool = namespace({ objectOptions: { codec } });
  const c = client(pool, { codec, batchSize: 7 }).db('it_bin').collection('docs');
  const at = new Date('2026-12-07T00:00:00Z');
  const bin = new BSON.Binary(new Uint8Array([1, 2, 3]));
  const { insertedId } = await c.insertOne({ at, bin, big: BSON.Long.fromString('9007199254740993') });
  const doc = await c.findOne({ _id: insertedId });
  assert.ok(doc.at instanceof Date && doc.at.getTime() === at.getTime());
  assert.deepEqual([...doc.bin.buffer], [1, 2, 3]);
  assert.equal(String(doc.big), '9007199254740993', 'a 64-bit integer keeps full precision');
  await c.insertMany(Array.from({ length: 20 }, (_, i) => ({ i })));
  let n = 0;
  for await (const _ of c.find({ i: { $gte: 0 } })) n += 1;
  assert.equal(n, 20);
  const again = await c.insertOne({ k: 1 }, { idempotencyKey: 'bin-1' });
  assert.ok((await c.insertOne({ k: 1 }, { idempotencyKey: 'bin-1' })).insertedId.equals(again.insertedId), 'stored binary results replay');
});

test('pool board: one row per object, updated in place, and replies carry the others\' load', async () => {
  // The MongoDB board, as used without a coordinator (coordinator: false).
  const pool = namespace({ objectOptions: { board: { intervalMs: 0 }, coordinator: false } });
  const db = 'it_board';
  const req = (slot) => ({ v: 2, uri, db, lane: 'user', calls: [{ coll: 'x', op: 'countDocuments', args: '[{}]' }], from: { pool: 'mongo', slot } });
  const s0 = pool.get('o0');
  const s1 = pool.get('o1');
  for (let i = 0; i < 30; i += 1) {
    await Promise.all([s0.execute(req(0)), s1.execute(req(1))]);
    await sleep(5);
  }
  const rows = await direct.db(db).collection('mep_pool').find({}).toArray();
  assert.deepEqual(rows.map((r) => r._id).sort(), ['mongo:0', 'mongo:1'], 'bounded: 60 updates, still one row per object');
  // Peers arrive with the next board read: poll for the condition instead of guessing a delay.
  let reply;
  for (let i = 0; i < 100; i += 1) {
    await s1.execute(req(1));
    reply = await s0.execute(req(0));
    if (reply.load.peers?.some(([slot]) => slot === 1)) break;
    await sleep(20);
  }
  assert.ok(reply.load.peers?.some(([slot, ratio, age]) => slot === 1 && ratio >= 0 && age >= 0 && age < 5000), 'pool-0 reports pool-1');
  assert.ok(!reply.load.peers.some(([slot]) => slot === 0), 'never itself');
  // The TTL index is created in the background (never on a request's path): wait for it.
  let ttl;
  for (let i = 0; i < 100 && !ttl; i += 1) {
    ttl = (await direct.db(db).collection('mep_pool').indexes()).find((x) => x.expireAfterSeconds);
    if (!ttl) await sleep(20);
  }
  assert.ok(ttl, 'rows of objects gone for an hour are removed by a TTL index');
});

test('location auto: one measurement for the deployment, then every object uses the winner', async () => {
  const pool = namespace();
  // 15 isolates: each has its own client state (a different binding object), sharing the objects.
  const isolates = Array.from({ length: 15 }, () => ({ ...pool, get: pool.get, idFromName: pool.idFromName }));
  const placed = await Promise.all(isolates.map((p) => client(p, { location: 'auto' }).placement()));
  assert.equal(new Set(placed).size, 1, 'everyone agrees');
  assert.ok(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me'].includes(placed[0]));
  assert.equal(pool.calls.get('probe'), 9, 'nine regions probed once, not once per isolate');
  assert.equal(pool.calls.get('placementSet'), 1);
  await client(isolates[0], { location: 'auto' }).db('it_place').collection('c').countDocuments();
  const poolObjects = [...pool.hints].filter(([name]) => /^mongo-[a-z0-9]+-\d+$/.test(name));
  assert.ok(poolObjects.length >= 1 && poolObjects.every(([, hint]) => hint === placed[0]), 'pool objects are created in the chosen region');
});

test('overload: 1,500 concurrent calls on objects limited to 8 in flight: spread, no lost writes', async () => {
  const pool = namespace({ env: { POOL_MAX_INFLIGHT: '8' } });
  const edge = client(pool, { size: 4, maxAttempts: 4 });
  const c = edge.db('it_load').collection('w');
  const results = await Promise.allSettled(Array.from({ length: 1500 }, (_, i) => (i % 3 === 0 ? c.insertOne({ i }) : c.countDocuments({ i: { $lt: 10 } }))));
  const failed = results.filter((r) => r.status === 'rejected');
  assert.ok(failed.every((r) => r.reason instanceof MongoEdgeBusyError), 'only clean busy refusals, nothing else');
  const insertsOk = results.filter((r, i) => i % 3 === 0 && r.status === 'fulfilled').length;
  assert.equal(await direct.db('it_load').collection('w').countDocuments(), insertsOk, 'every acknowledged insert is stored, none twice');
  const used = [...pool.instances.keys()].filter((n) => /-\d+$/.test(n)).length;
  assert.ok(used >= 2, `load spread over ${used} objects`);
  const s = edge.stats();
  assert.equal(s.counters.calls, 1500);
});

test('a timed-out read is stopped in MongoDB too (maxTimeMS from the deadline)', async () => {
  const c = client(namespace(), { timeoutMs: 300 }).db('it_deadline').collection('slow');
  await c.insertMany(Array.from({ length: 40 }, (_, i) => ({ i })));
  const marker = `deadline-${Date.now()}`;
  const t0 = Date.now();
  // $where runs JavaScript on the server: 50 ms per document, about 2 s in all.
  await assert.rejects(c.find({ $where: 'sleep(50) || true' }, { comment: marker }).toArray(), (e) => e.name === 'MongoEdgeTimeoutError' || e.codeName === 'MaxTimeMSExpired');
  assert.ok(Date.now() - t0 < 1500, 'the caller got its answer near its deadline');
  await sleep(500);
  const ops = await direct.db('admin').command({ currentOp: 1, 'command.comment': marker });
  assert.equal(ops.inprog.length, 0, 'no query left running on the server after the deadline');
});

test('idempotency keys work inside batches and interactive transactions', async () => {
  const db = client(namespace()).db('it_idem2');
  const orders = db.collection('orders');
  const send = () => db.batch([db.call('orders', 'insertOne', { sku: 'pen' }, { idempotencyKey: 'batch-1' }), db.call('orders', 'countDocuments', {})]);
  const [a] = await send();
  const [b] = await send();
  assert.ok(a.insertedId.equals(b.insertedId), 'the batch replays the stored result');
  const inTx = () => db.batch([db.call('orders', 'insertOne', { sku: 'cap' }, { idempotencyKey: 'tx-1' })], { transaction: true });
  await inTx();
  await inTx();
  const interactive = () => db.transaction(async (tx) => tx.collection('orders').insertOne({ sku: 'ink' }, { idempotencyKey: 'itx-1' }));
  const x = await interactive();
  const y = await interactive();
  assert.ok(x.insertedId.equals(y.insertedId));
  assert.deepEqual((await orders.find({}).sort({ sku: 1 })).map((d) => d.sku), ['cap', 'ink', 'pen'], 'each keyed write ran once');
});

test('a stream sorted by _id resumes after its object loses the cursor: nothing lost or repeated', async () => {
  const pool = namespace();
  const c = client(pool, { batchSize: 10 }).db('it_resume').collection('rows');
  await c.insertMany(Array.from({ length: 95 }, (_, i) => ({ _id: i, i })));
  const seen = [];
  let dropped = 0;
  for await (const doc of c.find({ i: { $gte: 0 } }).sort({ _id: 1 }).limit(90)) {
    seen.push(doc._id);
    if (seen.length === 25 || seen.length === 61) {
      // Simulate a restart: every pool object forgets its open cursors.
      for (const obj of pool.instances.values()) obj.cursors?.clear();
      dropped += 1;
    }
  }
  assert.equal(dropped, 2);
  assert.deepEqual(seen, Array.from({ length: 90 }, (_, i) => i), 'all 90 (the limit), in order, once each');
  const desc = [];
  for await (const doc of c.find({}).sort({ _id: -1 }).batchSize(7)) {
    desc.push(doc._id);
    if (desc.length === 10) for (const obj of pool.instances.values()) obj.cursors?.clear();
  }
  assert.deepEqual(desc, Array.from({ length: 95 }, (_, i) => 94 - i), 'descending too');
});

test('a stream in another order fails clearly when its object loses the cursor', async () => {
  const pool = namespace();
  const c = client(pool, { batchSize: 5 }).db('it_resume').collection('rows2');
  await c.insertMany(Array.from({ length: 20 }, (_, i) => ({ i })));
  await assert.rejects(
    (async () => {
      let n = 0;
      for await (const _ of c.find({}).sort({ i: 1 })) if (++n === 6) for (const obj of pool.instances.values()) obj.cursors?.clear();
    })(),
    (e) => e.name === 'MongoEdgeCursorLost' && e.details.delivered >= 6 && /sorted by _id/.test(e.message)
  );
});

// The edge client and the pool object end to end, in process: a fake namespace creates one pool
// object per name (each in its own simulated isolate), every request and reply crosses a
// structuredClone (as Workers RPC does), and an in-memory MongoClient counts what reached it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId, EJSON } from 'bson';
import { mongoEdge, defineMongoObject, MongoEdgeError, MongoEdgeBusyError, MongoEdgeTimeoutError, PROTOCOL_VERSION } from '../dist/db/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => EJSON.stringify(a) === EJSON.stringify(b);
/** A deep copy that keeps BSON types (structuredClone would turn an ObjectId into a plain object). */
const copy = (x) => EJSON.parse(EJSON.stringify(x, { relaxed: true }), { relaxed: true });

/** An in-memory cluster: db → collection → documents. */
function cluster() {
  const data = new Map();
  const stats = { findOne: 0, find: 0, insertOne: 0, insertMany: 0, updateOne: 0, sessions: 0, clients: 0 };
  const coll = (db, name) => {
    const key = `${db}.${name}`;
    if (!data.has(key)) data.set(key, []);
    return data.get(key);
  };
  return { data, stats, coll };
}

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([k, v]) => {
    if (v && typeof v === 'object' && '$in' in v) return v.$in.some((x) => same(doc[k], x));
    return same(doc[k], v);
  });
}

/** A MongoClient class over a cluster; `delayMs` slows every call, `slowOnly` limits it to one collection. */
function fakeMongoClient(c, { delayMs: baseDelay = 0, slowOnly = null } = {}) {
  return class FakeMongoClient {
    constructor(uri, options) {
      this.uri = uri;
      this.options = options;
      c.stats.clients += 1;
    }
    async connect() {}
    async close() {}
    startSession() {
      c.stats.sessions += 1;
      return { withTransaction: async (fn) => fn(), endSession: async () => {} };
    }
    db(dbName) {
      return {
        collection: (name) => {
          const docs = c.coll(dbName, name);
          const delayMs = slowOnly && slowOnly !== name ? 0 : baseDelay;
          return {
            async findOne(filter, options) {
              c.stats.findOne += 1;
              await sleep(delayMs);
              const d = docs.find((x) => matches(x, filter));
              return d ? copy(d) : null;
            },
            find(filter, options = {}) {
              c.stats.find += 1;
              const all = docs.filter((x) => matches(x, filter)).slice(0, options.limit ?? Infinity);
              return {
                async *[Symbol.asyncIterator]() {
                  await sleep(delayMs);
                  for (const d of all) yield copy(d);
                },
                async toArray() {
                  await sleep(delayMs);
                  return all.map((d) => copy(d));
                },
                async close() {},
              };
            },
            async insertOne(doc) {
              c.stats.insertOne += 1;
              await sleep(delayMs);
              doc._id ??= new ObjectId();
              if (docs.some((d) => same(d._id, doc._id))) throw Object.assign(new Error('E11000 duplicate key'), { name: 'MongoServerError', code: 11000, keyValue: { _id: doc._id } });
              docs.push(copy(doc));
              return { acknowledged: true, insertedId: doc._id };
            },
            async insertMany(list) {
              c.stats.insertMany += 1;
              await sleep(delayMs);
              const writeErrors = [];
              list.forEach((doc, index) => {
                doc._id ??= new ObjectId();
                if (docs.some((d) => same(d._id, doc._id))) writeErrors.push({ index, code: 11000, errmsg: 'E11000 duplicate key' });
                else docs.push(copy(doc));
              });
              if (writeErrors.length) throw Object.assign(new Error('bulk write'), { name: 'MongoBulkWriteError', writeErrors });
              return { acknowledged: true, insertedCount: list.length, insertedIds: Object.fromEntries(list.map((d, i) => [i, d._id])) };
            },
            async updateOne(filter, update) {
              c.stats.updateOne += 1;
              await sleep(delayMs);
              const d = docs.find((x) => matches(x, filter));
              if (d) Object.assign(d, update.$set ?? {});
              return { acknowledged: true, matchedCount: d ? 1 : 0, modifiedCount: d ? 1 : 0, upsertedCount: 0, upsertedId: null };
            },
            async countDocuments(filter) {
              await sleep(delayMs);
              return docs.filter((x) => matches(x, filter)).length;
            },
          };
        },
      };
    }
  };
}

/**
 * A Durable Object namespace whose objects are pool objects, each defined separately (its own
 * isolate), reached through structuredClone like Workers RPC. `perObject(name)` customizes one.
 */
function rpcNamespace({ c, env: envIn = { MONGODB_URI: 'mongodb://env-cluster' }, objectOptions = {}, perObject = () => ({}) }) {
  const env = { ...envIn };
  const instances = new Map();
  const log = { gets: [], warms: [] };
  return {
    log,
    instances,
    idFromName: (name) => name,
    get(id) {
      log.gets.push(id);
      if (!instances.has(id)) {
        const extra = perObject(id);
        const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c, extra), ...objectOptions });
        instances.set(id, new Pool({}, env));
      }
      const obj = instances.get(id);
      return new Proxy(
        {},
        {
          get: (_, method) => {
            if (method === 'then') return undefined;
            if (method === 'warm') return async (uri) => (log.warms.push(id), obj.warm(uri));
            return async (...args) => structuredClone(await obj[method](...structuredClone(args)));
          },
        }
      );
    },
  };
}

test('CRUD round trip: ObjectId and Date survive the trip both ways', async () => {
  const c = cluster();
  const pool = rpcNamespace({ c });
  const db = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop');
  const items = db.collection('items');
  const at = new Date('2026-01-02T03:04:05Z');
  const { insertedId } = await items.insertOne({ name: 'pen', at, price: 2.5 });
  assert.ok(insertedId instanceof ObjectId, 'insertedId arrives as an ObjectId');
  const found = await items.findOne({ _id: insertedId });
  assert.ok(found._id instanceof ObjectId && found._id.equals(insertedId));
  assert.ok(found.at instanceof Date && found.at.getTime() === at.getTime());
  assert.equal(found.price, 2.5);
  const upd = await items.updateOne({ _id: insertedId }, { $set: { price: 3 } });
  assert.equal(upd.modifiedCount, 1);
  assert.equal((await items.findOne({ name: 'pen' })).price, 3);
  assert.equal(await items.countDocuments({}), 1);
  assert.deepEqual(await items.find({ name: 'nothing' }), []);
  assert.equal(await items.findOne({ name: 'nothing' }), null);
});

test('find resolves to an array, honours limit, and refuses more than maxDocuments', async () => {
  const c = cluster();
  for (let i = 0; i < 30; i += 1) c.coll('shop', 'items').push({ _id: i, n: i });
  const pool = rpcNamespace({ c, objectOptions: { maxDocuments: 20 } });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop').collection('items');
  assert.equal((await items.find({}, { limit: 5 })).length, 5);
  assert.equal((await items.find({}, { limit: 20 })).length, 20);
  await assert.rejects(items.find({}).toArray(), (e) => e instanceof MongoEdgeError && e.name === 'MongoEdgeResultTooLarge');
});

test('consolidation is opt-in: off by default every read runs; with consolidate: true, 50 identical concurrent reads reach the database once', async () => {
  const c0 = cluster();
  c0.coll('shop', 'items').push({ _id: 1, sku: 'A' });
  const plain = mongoEdge({ pool: rpcNamespace({ c: c0, perObject: () => ({ delayMs: 10 }) }), uri: 'mongodb://a', hedge: false }).db('shop').collection('items');
  await Promise.all(Array.from({ length: 10 }, () => plain.findOne({ sku: 'A' })));
  assert.equal(c0.stats.findOne, 10, 'default: no cross-caller sharing (D10)');

  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1, sku: 'A' });
  const pool = rpcNamespace({ c, perObject: () => ({ delayMs: 10 }) });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, consolidate: true }).db('shop').collection('items');
  const results = await Promise.all(Array.from({ length: 50 }, () => items.findOne({ sku: 'A' })));
  assert.ok(results.every((r) => r.sku === 'A'));
  assert.equal(c.stats.findOne, 1);
});

test('micro-batching: concurrent findOne({ _id }) calls become one $in query; each caller gets its own document', async () => {
  const c = cluster();
  for (let i = 0; i < 40; i += 1) c.coll('shop', 'items').push({ _id: i, n: i * 10 });
  const pool = rpcNamespace({ c, objectOptions: { batch: { windowMs: 5 } } });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop').collection('items');
  const ids = [3, 7, 7, 11, 99, 0, 39]; // a duplicate and a missing id
  const docs = await Promise.all(ids.map((_id) => items.findOne({ _id })));
  assert.deepEqual(docs.map((d) => d?.n ?? null), [30, 70, 70, 110, null, 0, 390]);
  assert.equal(c.stats.find, 1, 'one $in query');
  assert.equal(c.stats.findOne, 0);
});

test('insert coalescing: one insertMany for many insertOne calls; a duplicate fails only its own caller', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 'taken' });
  const pool = rpcNamespace({ c, objectOptions: { batch: { windowMs: 5, inserts: true } } });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop').collection('items');
  const settled = await Promise.allSettled([items.insertOne({ _id: 'a' }), items.insertOne({ _id: 'taken' }), items.insertOne({ v: 1 })]);
  assert.equal(c.stats.insertMany, 1);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[0].value.insertedId, 'a');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[1].reason.code, 11000);
  assert.ok(settled[2].value.insertedId instanceof ObjectId);
});

test('overflow: a full pool-0 refuses before running, and the query runs on pool-1', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1' };
  const pool = rpcNamespace({ c, env, perObject: () => ({ delayMs: 30 }) });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 3 }).db('shop').collection('items');
  const [a, b] = await Promise.all([items.updateOne({ _id: 1 }, { $set: { a: 1 } }), items.updateOne({ _id: 1 }, { $set: { b: 1 } })]);
  assert.equal(a.matchedCount + b.matchedCount, 2);
  const names = [...pool.instances.keys()];
  assert.ok(names.some((n) => n.endsWith('-0')) && names.some((n) => n.endsWith('-1')), `objects used: ${names}`);
  assert.equal(c.stats.updateOne, 2, 'each write ran exactly once');
});

test('every object full, waiting turned off: MongoEdgeBusyError, and nothing ran twice', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1' };
  const pool = rpcNamespace({ c, env, perObject: () => ({ delayMs: 40 }) });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 2, waitWhenFull: false, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 } }).db('shop').collection('items');
  const settled = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => items.updateOne({ _id: 1 }, { $set: { [`k${i}`]: i } })));
  const busy = settled.filter((s) => s.status === 'rejected');
  assert.ok(busy.length >= 3, `${busy.length} refused`);
  assert.ok(busy.every((s) => s.reason instanceof MongoEdgeBusyError && s.reason.retryAfterMs >= 0));
  assert.equal(c.stats.updateOne, settled.length - busy.length, 'refused writes never ran');
});

test('every object full (default): calls wait their turn, all run, each exactly once', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1' };
  const pool = rpcNamespace({ c, env, perObject: () => ({ delayMs: 20 }) });
  const edge = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 2, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 } });
  const items = edge.db('shop').collection('items');
  const settled = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => items.updateOne({ _id: 1 }, { $set: { [`k${i}`]: i } })));
  assert.deepEqual(settled.filter((s) => s.status === 'rejected').map((s) => s.reason?.message), []);
  assert.equal(c.stats.updateOne, 8, 'each write ran once');
  assert.ok(edge.stats().counters.waits > 0, 'some calls waited in an object queue');
});

test('the queue is bounded: past maxInFlight × (1 + waitQueue) an object refuses even waiting calls', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1' };
  const pool = rpcNamespace({ c, env, objectOptions: { waitQueue: 2 }, perObject: () => ({ delayMs: 30 }) });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 1 }).db('shop').collection('items');
  const settled = await Promise.allSettled(Array.from({ length: 10 }, () => items.findOne({ _id: 1 }, { projection: { _id: 1 }, comment: Math.random() })));
  const ok = settled.filter((s) => s.status === 'fulfilled').length;
  assert.ok(ok >= 3 && ok < 10, `${ok} served: 1 running + 2 queued at a time, the rest refused`);
  assert.ok(settled.filter((s) => s.status === 'rejected').every((s) => s.reason instanceof MongoEdgeBusyError));
});

test('no coordinator binding is needed: a pool object with only its connection string serves (2.0 failed with MongoEdgeConfigError)', async () => {
  const c = cluster();
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c) });
  const reply = await new Pool({}, { MONGODB_URI: 'mongodb://x' }).execute({ v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }], from: { pool: 'mongo', slot: 0, base: 'mongo-x' } });
  assert.equal(reply.ok, true);
  const optOut = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c), coordinator: false });
  assert.equal((await new optOut({}, { MONGODB_URI: 'mongodb://x' }).execute({ v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }] })).ok, true, 'coordinator: false still works');
});

test('deadline: a slow answer becomes MongoEdgeTimeoutError after timeoutMs', async () => {
  const c = cluster();
  const pool = rpcNamespace({ c, perObject: () => ({ delayMs: 300 }) });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, timeoutMs: 50 }).db('shop').collection('items');
  const t0 = Date.now();
  await assert.rejects(items.findOne({ x: 1 }), MongoEdgeTimeoutError);
  assert.ok(Date.now() - t0 < 250);
});

test('hedged reads: when pool-0 is slow, a hedge to pool-1 answers first', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1, v: 'x' });
  const pool = rpcNamespace({ c, perObject: (name) => ({ delayMs: name.endsWith('-0') ? 400 : 1, slowOnly: 'items' }) });
  const edge = mongoEdge({ pool, uri: 'mongodb://h', size: 2, hedge: { warmupSamples: 3, minMs: 1, quantile: 0.5, ratio: 1 } });
  const items = edge.db('shop').collection('items');
  // Warm the latency estimate with fast reads (only the 'items' collection is slow on pool-0).
  for (let i = 0; i < 5; i += 1) await edge.db('shop').collection('fast').countDocuments({ i });
  const t0 = Date.now();
  const doc = await items.findOne({ v: 'x' });
  assert.equal(doc.v, 'x');
  assert.ok(Date.now() - t0 < 350, `took ${Date.now() - t0} ms: the hedge should win`);
});

test('batch: several calls in one round trip, in one transaction', async () => {
  const c = cluster();
  c.coll('shop', 'stock').push({ _id: 'pen', qty: 5 });
  const pool = rpcNamespace({ c });
  const db = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop');
  const results = await db.batch([db.call('orders', 'insertOne', { _id: 'o1', sku: 'pen' }), db.call('stock', 'updateOne', { _id: 'pen' }, { $set: { qty: 4 } })], { transaction: true });
  assert.equal(results.length, 2);
  assert.equal(results[0].insertedId, 'o1');
  assert.equal(results[1].modifiedCount, 1);
  assert.equal(c.stats.sessions, 1, 'ran in a session');
});

test('the object rejects bad requests before they reach the driver', async () => {
  const c = cluster();
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c) });
  const obj = new Pool({}, { MONGODB_URI: 'mongodb://x' });
  const wrongVersion = await obj.execute({ v: 999, db: 'shop', calls: [] });
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.error.name, 'MongoEdgeProtocolError');
  for (const op of ['watch', '_private', 'constructor']) {
    const denied = await obj.execute({ v: PROTOCOL_VERSION, db: 'shop', calls: [{ coll: 'items', op, args: '[]' }] });
    assert.equal(denied.error.name, 'MongoEdgeInvalidRequest', op);
  }
  const badChain = await obj.execute({ v: PROTOCOL_VERSION, db: 'shop', calls: [{ coll: 'items', op: 'find', args: '[{}]', chain: [['forEach', '[]']] }] });
  assert.equal(badChain.error.name, 'MongoEdgeInvalidRequest', 'only cursor methods may be chained');
  const noCalls = await obj.execute({ v: PROTOCOL_VERSION, db: 'shop', calls: [] });
  assert.equal(noCalls.error.name, 'MongoEdgeInvalidRequest');
  const expired = await obj.execute({ v: PROTOCOL_VERSION, db: 'shop', calls: [{ coll: 'i', op: 'findOne', args: '[{}]' }], budgetMs: 0 });
  assert.equal(expired.busy, true, 'past its deadline: not started');
  assert.equal(c.stats.clients, 0, 'invalid requests never opened a connection');
  const noUri = await new Pool({}, {}).execute({ v: PROTOCOL_VERSION, db: 'shop', calls: [{ coll: 'i', op: 'findOne', args: '[{}]' }] });
  assert.equal(noUri.error.name, 'MongoEdgeConfigError');
});

test('different connection strings use different objects; without one, objects read MONGODB_URI', async () => {
  const c = cluster();
  const pool = rpcNamespace({ c });
  await mongoEdge({ pool, uri: 'mongodb://one', hedge: false }).db('d').collection('c').countDocuments();
  await mongoEdge({ pool, uri: 'mongodb://two', hedge: false }).db('d').collection('c').countDocuments();
  await mongoEdge({ pool, hedge: false }).db('d').collection('c').countDocuments();
  const names = [...new Set(pool.log.gets)];
  assert.equal(names.length, 3, names.join(', '));
  assert.ok(names.some((n) => n.startsWith('mongo-env-')));
});

test('warm-ahead: a busy pool-0 wakes pool-1 before it is needed', async () => {
  const c = cluster();
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '4' };
  const pool = rpcNamespace({ c, env, perObject: () => ({ delayMs: 30 }) });
  const waits = [];
  const items = mongoEdge({ pool, uri: 'mongodb://w', hedge: false, size: 3, waitUntil: (p) => waits.push(p) }).db('d').collection('c');
  await Promise.all(Array.from({ length: 4 }, (_, i) => items.countDocuments({ i })));
  await Promise.all(waits);
  assert.ok(pool.log.warms.some((n) => n.endsWith('-1')), `warmed: ${pool.log.warms}`);
});

// Regression: Cloudflare ties sockets to the Durable Object that opened them, so two objects in one
// isolate (two instances of the same class here) must never share a client. Sharing one per isolate
// failed in workerd with "Cannot perform I/O on behalf of a different Durable Object" and lost writes.
test('two pool object instances never share a client, even in one isolate', async () => {
  const c = cluster();
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c) });
  const env = { MONGODB_URI: 'mongodb://same-cluster' };
  const a = new Pool({}, env);
  const b = new Pool({}, env);
  const req = { v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }] };
  assert.equal((await a.execute(req)).ok, true);
  assert.equal((await b.execute(req)).ok, true);
  assert.equal(c.stats.clients, 2, 'one client per object instance');
  assert.equal((await a.stats()).clusters.length, 1);
});

// ── lanes at the door, size cap, protocol window ────────────────────────────────────────────────

test('admin calls get into an object that user calls have filled; background stops at half', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c, { delayMs: 60 }) });
  const obj = new Pool({}, { MONGODB_URI: 'mongodb://x', POOL_MAX_INFLIGHT: '4' });
  const req = (lane, i) => ({ v: PROTOCOL_VERSION, db: 'shop', lane, consolidate: false, calls: [{ coll: 'items', op: 'findOne', args: `[{"_id":1},{"comment":"${lane}${i}"}]` }] });
  const users = Array.from({ length: 4 }, (_, i) => obj.execute(req('user', i)));
  await sleep(5);
  const userOver = await obj.execute(req('user', 9));
  assert.equal(userOver.busy, true, 'a fifth user call is refused: the object is full');
  const admins = await Promise.all(Array.from({ length: 4 }, (_, i) => obj.execute(req('admin', i))));
  assert.ok(admins.every((r) => r.ok), 'four admin calls get in above the limit (adminReserve 4)');
  assert.equal((await obj.execute(req('admin', 9))).ok, true, 'and more once the first have finished');
  await Promise.all(users);

  const bg = Array.from({ length: 2 }, (_, i) => obj.execute(req('background', i)));
  await sleep(5);
  assert.equal((await obj.execute(req('background', 9))).busy, true, 'background stops at 50% of 4 = 2');
  assert.equal((await obj.execute(req('user', 10))).ok, true, 'while user calls still get in');
  await Promise.all(bg);
});

test('a version 1 request is still answered (gradual deploys); anything else is refused', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1, n: 7 });
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeMongoClient(c), coordinator: false });
  const obj = new Pool({}, { MONGODB_URI: 'mongodb://x' });
  const v1 = await obj.execute({ v: 1, db: 'shop', calls: [{ coll: 'items', op: 'findOne', args: '[{"_id":1}]' }] });
  assert.equal(v1.ok, true);
  assert.equal(EJSON.parse(v1.data).n, 7);
  for (const v of [0, 3, '2', undefined]) assert.equal((await obj.execute({ v, db: 'shop', calls: [] })).error?.name, 'MongoEdgeProtocolError', String(v));
});

test('a reply over maxReplyBytes fails with MongoEdgeResultTooLarge, not a transport error', async () => {
  const c = cluster();
  for (let i = 0; i < 40; i += 1) c.coll('shop', 'big').push({ _id: i, blob: 'x'.repeat(10_000) });
  const pool = rpcNamespace({ c, objectOptions: { maxReplyBytes: 100_000 } });
  const big = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop').collection('big');
  await assert.rejects(big.find({}).toArray(), (e) => e.name === 'MongoEdgeResultTooLarge' && /stream it/.test(e.message));
  assert.equal((await big.find({}, { limit: 5 }).toArray()).length, 5, 'a smaller result passes');
});

test('cursor next(), hasNext() and close() follow the driver: one document at a time', async () => {
  const c = cluster();
  for (let i = 0; i < 5; i += 1) c.coll('shop', 'seq').push({ _id: i });
  const pool = rpcNamespace({ c });
  const cur = mongoEdge({ pool, uri: 'mongodb://a', hedge: false }).db('shop').collection('seq').find({});
  assert.equal(await cur.hasNext(), true);
  assert.equal((await cur.next())._id, 0);
  assert.equal((await cur.next())._id, 1);
  await cur.close();
  assert.equal(await cur.next(), null, 'closed');
});

test('cells: traffic fills cell 0, spills into cell 1 only when cell 0 is full, and each write runs once', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1', POOL_CELLS: '2' };
  const pool = rpcNamespace({ c, env, perObject: () => ({ delayMs: 30 }) });
  const edge = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 2, cells: 2, maxAttempts: 4, waitWhenFull: false, retryBudget: { ratio: 1, minPerSecond: 100, maxTokens: 100 } });
  const items = edge.db('shop').collection('items');
  await items.updateOne({ _id: 1 }, { $set: { first: true } });
  assert.match(pool.log.gets[0], /^mongo-[a-z0-9]+-0$/, 'a quiet app uses cell 0 object 0, under its pre-cells name');
  const settled = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => items.updateOne({ _id: 1 }, { $set: { [`k${i}`]: i } })));
  assert.deepEqual(settled.filter((s) => s.status === 'rejected').map((s) => s.reason?.message), []);
  assert.equal(c.stats.updateOne, 5, 'each write ran once');
  const used = new Set(pool.log.gets);
  assert.ok([...used].some((n) => /-c1-[01]$/.test(n)), `cell 1 took the overflow (${[...used].join(', ')})`);
  assert.equal(edge.stats().objects, 4);
  assert.equal(edge.stats().cells, 2);
});

test('cells: a Worker whose cell count differs from POOL_CELLS is refused before anything runs', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const pool = rpcNamespace({ c, env: { MONGODB_URI: 'mongodb://env' } });
  const items = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 2, cells: 2 }).db('shop').collection('items');
  await assert.rejects(items.updateOne({ _id: 1 }, { $set: { x: 1 } }), (e) => e instanceof MongoEdgeError && /POOL_CELLS=1/.test(e.message));
  assert.equal(c.stats.updateOne, 0, 'nothing ran');
});

test('queueMs bounds how long a call queues in an object, apart from its deadline; refused calls never ran', async () => {
  const c = cluster();
  c.coll('shop', 'items').push({ _id: 1 });
  const env = { MONGODB_URI: 'mongodb://env', POOL_MAX_INFLIGHT: '1' };
  const pool = rpcNamespace({ c, env, objectOptions: { clientOptions: { maxPoolSize: 1 } }, perObject: () => ({ delayMs: 60 }) });
  const edge = mongoEdge({ pool, uri: 'mongodb://a', hedge: false, size: 1, queueMs: 20, timeoutMs: 5000, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 } });
  const items = edge.db('shop').collection('items');
  const t0 = Date.now();
  const settled = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => items.updateOne({ _id: 1 }, { $set: { [`k${i}`]: i } })));
  const refused = settled.filter((s) => s.status === 'rejected');
  assert.ok(refused.length >= 3, `${refused.length} refused`);
  assert.ok(refused.every((s) => s.reason instanceof MongoEdgeBusyError), refused.map((s) => s.reason?.message).join());
  assert.equal(c.stats.updateOne, settled.length - refused.length, 'refused writes never ran');
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms: nobody queued toward the 5 s deadline`);
});

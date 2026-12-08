// Pool coordination, built into the pool: object 0 hosts the shared load table (in memory) and the
// leases of the global budget (in its own storage); the other objects send it heartbeats. Covers
// the table, the budget, restarts, and how objects behave when object 0 is slow or down (they must
// keep serving).
import test from 'node:test';
import assert from 'node:assert/strict';
import { defineMongoCoordinator, defineMongoObject, mongoEdge, PROTOCOL_VERSION } from '../dist/db/index.js';
import { memoryStorage, poolNamespace, rng } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const beat = (slot, active, extra = {}) => ({ pool: 'mongo-x', slot, load: { active, limit: 64, queueMs: 0 }, want: 8, ...extra });
/** Object 0 of a pool, alone, for the table's own rules. */
const objectZero = (options = {}, env = {}, storage = memoryStorage()) => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), ...options });
  return new Pool({ storage }, env);
};
const req = (slot, base = 'mongo-x') => ({ v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }], from: { pool: 'mongo', slot, base } });

test('pool table: each object sees the others of its pool, never itself or another pool', async () => {
  const zero = objectZero();
  await zero.coordBeat(beat(0, 10));
  await zero.coordBeat(beat(1, 32));
  await zero.coordBeat({ ...beat(5, 64), pool: 'other' });
  const r = await zero.coordBeat(beat(2, 0));
  assert.deepEqual(
    r.peers.map(([s, ratio]) => [s, ratio]).sort((a, b) => a[0] - b[0]),
    [
      [0, 0.156],
      [1, 0.5],
    ]
  );
  assert.equal(r.lease, null, 'no budget: no lease, no limit');
});

test('pool table: rows older than freshMs are not shared', async () => {
  const zero = objectZero({ coordinator: { freshMs: 30 } });
  await zero.coordBeat(beat(0, 10));
  await sleep(50);
  assert.deepEqual((await zero.coordBeat(beat(1, 10))).peers, []);
});

test('budget: the sum of live leases never exceeds it, under random joins, renewals and leaves', async () => {
  const random = rng(7);
  const zero = objectZero({ coordinator: { budget: 20 } });
  const epochs = new Map();
  for (let step = 0; step < 2000; step += 1) {
    const slot = random.int(0, 9);
    if (random.bool(0.15) && epochs.has(slot)) {
      await zero.coordLeave('mongo-x', slot, epochs.get(slot));
      epochs.delete(slot);
    } else {
      const r = await zero.coordBeat(beat(slot, random.int(0, 64), { want: random.int(1, 12), ...(epochs.has(slot) ? { epoch: epochs.get(slot) } : {}) }));
      epochs.set(slot, r.lease.epoch);
    }
    const s = await zero.coordStats();
    assert.ok(s.granted <= 20, `step ${step}: granted ${s.granted} > 20`);
  }
});

test('budget: a leaving object frees its permits for the next one at once', async () => {
  const zero = objectZero({ coordinator: { budget: 10 } });
  const a = await zero.coordBeat(beat(1, 1, { want: 8 }));
  const b = await zero.coordBeat(beat(2, 1, { want: 8 }));
  assert.deepEqual([a.lease.granted, b.lease.granted], [8, 2]);
  await zero.coordLeave('mongo-x', 1, a.lease.epoch);
  const b2 = await zero.coordBeat(beat(2, 1, { want: 8 }));
  assert.equal(b2.lease.granted, 8, 're-granted from the freed permits');
});

test('budget: DB_GLOBAL_BUDGET overrides the option; a restarted object 0 restores leases from its storage (no double grant)', async () => {
  const storage = memoryStorage();
  const before = objectZero({ coordinator: { budget: 100 } }, { DB_GLOBAL_BUDGET: '10' }, storage);
  assert.equal((await before.coordBeat(beat(1, 1, { want: 8 }))).lease.granted, 8);
  assert.ok(storage.m.has('mep:leases'), 'leases are in object 0 storage');
  const after = objectZero({ coordinator: { budget: 100 } }, { DB_GLOBAL_BUDGET: '10' }, storage); // evicted and restarted
  assert.equal((await after.coordBeat(beat(2, 1, { want: 8 }))).lease.granted, 2, 'the restored lease of object 1 still counts');
});

test('no second binding: an object with only its own binding serves and coordinates (2.0 required MONGO_COORDINATOR)', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 5 });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x' });
  const one = pool.get(pool.idFromName('mongo-x-1'));
  assert.equal((await one.execute(req(1))).ok, true);
  await sleep(10);
  assert.ok(pool.calls.some((c) => c.name === 'mongo-x-0' && c.method === 'coordBeat'), 'object 1 reported to object 0');
  const stats = await one.stats();
  assert.equal(stats.clusters[0].coordinator.degraded, false);
});

test('heartbeats flow only with traffic, at most once per beatMs, to object 0, and carry peers to the Worker', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 20 });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x' });
  const zero = pool.get(pool.idFromName('mongo-x-0'));
  const one = pool.get(pool.idFromName('mongo-x-1'));
  for (let i = 0; i < 50; i += 1) await Promise.all([zero.execute(req(0)), one.execute(req(1))]);
  const beats = pool.calls.filter((c) => c.method === 'coordBeat');
  assert.ok(beats.length >= 1 && beats.length <= 8, `${beats.length} heartbeat RPCs for 100 requests: rate limited, not per request`);
  assert.ok(
    beats.every((c) => c.name === 'mongo-x-0'),
    'every heartbeat goes to object 0'
  );
  assert.equal(
    pool.calls.filter((c) => c.name === 'mongo-x-1' && c.method === 'coordBeat').length,
    0,
    'object 0 beats locally, without RPC'
  );
  await sleep(25);
  await zero.execute(req(0));
  await sleep(5);
  const r = await zero.execute(req(0));
  assert.ok(r.load.peers?.some(([slot]) => slot === 1), 'object 0 replies carry object 1');
  assert.ok((await zero.stats()).pool.objects.length >= 2, 'object 0 hosts the table');
  const quiet = pool.calls.filter((c) => c.method === 'coordBeat').length;
  await sleep(60);
  assert.equal(pool.calls.filter((c) => c.method === 'coordBeat').length, quiet, 'no traffic: no heartbeats (the pool can sleep)');
});

test('with a budget the lease caps the gate; object 0 down never fails a query (fail open)', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 10, coordinator: { budget: 3 } });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x' });
  const one = pool.get(pool.idFromName('mongo-x-1'));
  await one.execute(req(1));
  await sleep(5);
  const s1 = (await one.stats()).clusters[0];
  assert.equal(s1.coordinator.granted, 3);
  assert.equal(s1.gate.limit <= 3, true, 'gate capped at the lease');
  pool.down.add('mongo-x-0');
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await one.execute(req(1))).ok, true, 'queries keep working');
    await sleep(2);
  }
  const s2 = (await one.stats()).clusters[0];
  assert.equal(s2.coordinator.degraded, true);
  assert.equal(s2.coordinator.granted, 3, 'fail open: the last lease is kept');
});

test('a binding that names another class is detected: no stray object is created, queries still work', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 5 });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x' });
  const other = poolNamespace(Pool, {}); // another class bound as MONGO_POOL by mistake
  const obj = new Pool({ id: { equals: () => false }, storage: memoryStorage() }, { MONGODB_URI: 'mongodb://x', MONGO_POOL: other });
  assert.equal((await obj.execute(req(1))).ok, true);
  await sleep(10);
  assert.equal(other.instances.size, 0, 'nothing created through the wrong binding');
  const s = (await obj.stats()).clusters[0].coordinator;
  assert.equal(s.degraded, true);
  assert.match(s.error, /MONGO_POOL/);
  assert.equal(pool.instances.size, 0);
});

test('coordinator: false turns coordination off: no heartbeats, no peers', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 1, coordinator: false });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x' });
  for (let i = 0; i < 10; i += 1) await pool.get(pool.idFromName('mongo-x-1')).execute(req(1));
  assert.equal(pool.calls.filter((c) => c.method === 'coordBeat').length, 0);
  assert.equal((await pool.get(pool.idFromName('mongo-x-1')).stats()).clusters[0].coordinator, null);
});

test('end to end: Worker client → pool objects → object 0, peers steer the router', async () => {
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(5), beatMs: 5 });
  const pool = poolNamespace(Pool, { MONGODB_URI: 'mongodb://x', POOL_MAX_INFLIGHT: '8' });
  const edge = mongoEdge({ pool, uri: 'mongodb://x', size: 3, hedge: false });
  const c = edge.db('d').collection('c');
  const results = await Promise.allSettled(Array.from({ length: 200 }, () => c.countDocuments({})));
  assert.equal(results.filter((r) => r.status === 'rejected').length, 0, 'all served (waiting when full)');
  assert.ok(pool.instances.size >= 2, 'spread over several objects');
  const zero = [...pool.instances.keys()].find((n) => n.endsWith('-0'));
  assert.ok(pool.calls.some((x) => x.method === 'coordBeat' && x.name === zero), 'heartbeats reached object 0 by its real name');
});

test('deprecated defineMongoCoordinator still builds and answers (2.0 code keeps working)', async () => {
  const Coord = defineMongoCoordinator({ base: class {}, budget: 4 });
  const c = new Coord({ storage: memoryStorage() }, {});
  assert.equal((await c.beat(beat(0, 1, { want: 8 }))).lease.granted, 4);
  assert.equal((await c.stats()).granted, 4);
});

/** A minimal MongoClient: every collection method answers after `delayMs`. */
function fakeClient(delayMs = 0) {
  return class {
    async connect() {}
    async close() {}
    db() {
      return {
        collection: () => ({
          countDocuments: async () => {
            await sleep(delayMs);
            return 0;
          },
        }),
      };
    }
  };
}

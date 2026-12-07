// The pool coordinator: the shared pool table, the global budget as leases, restarts, and how pool
// objects behave when it is slow or down (they must keep serving).
import test from 'node:test';
import assert from 'node:assert/strict';
import { defineMongoCoordinator, defineMongoObject, mongoEdge, PROTOCOL_VERSION } from '../dist/db/index.js';
import { coordinatorNamespace, rng } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const memory = () => {
  const m = new Map();
  return { m, get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
};
const beat = (slot, active, extra = {}) => ({ pool: 'mongo', slot, load: { active, limit: 64, queueMs: 0 }, want: 8, ...extra });

test('pool table: each object sees the others of its pool, never itself or another pool', async () => {
  const Coord = defineMongoCoordinator({ base: class {} });
  const c = new Coord({ storage: memory() }, {});
  await c.beat(beat(0, 10));
  await c.beat(beat(1, 32));
  await c.beat({ ...beat(5, 64), pool: 'other' });
  const r = await c.beat(beat(2, 0));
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
  const Coord = defineMongoCoordinator({ base: class {}, freshMs: 30 });
  const c = new Coord({ storage: memory() }, {});
  await c.beat(beat(0, 10));
  await sleep(50);
  assert.deepEqual((await c.beat(beat(1, 10))).peers, []);
});

test('budget: the sum of live leases never exceeds it, under random joins, renewals and leaves', async () => {
  const random = rng(7);
  const Coord = defineMongoCoordinator({ base: class {}, budget: 20 });
  const c = new Coord({ storage: memory() }, {});
  const epochs = new Map();
  for (let step = 0; step < 2000; step += 1) {
    const slot = random.int(0, 9);
    if (random.bool(0.15) && epochs.has(slot)) {
      await c.leave('mongo', slot, epochs.get(slot));
      epochs.delete(slot);
    } else {
      const r = await c.beat(beat(slot, random.int(0, 64), { want: random.int(1, 12), ...(epochs.has(slot) ? { epoch: epochs.get(slot) } : {}) }));
      epochs.set(slot, r.lease.epoch);
    }
    const s = await c.stats();
    assert.ok(s.granted <= 20, `step ${step}: granted ${s.granted} > 20`);
  }
});

test('budget: a leaving object frees its permits for the next one at once', async () => {
  const Coord = defineMongoCoordinator({ base: class {}, budget: 10 });
  const c = new Coord({ storage: memory() }, {});
  const a = await c.beat(beat(0, 1, { want: 8 }));
  const b = await c.beat(beat(1, 1, { want: 8 }));
  assert.deepEqual([a.lease.granted, b.lease.granted], [8, 2]);
  await c.leave('mongo', 0, a.lease.epoch);
  const b2 = await c.beat(beat(1, 1, { want: 8 }));
  assert.equal(b2.lease.granted, 8, 're-granted from the freed permits');
});

test('budget: DB_GLOBAL_BUDGET overrides the option; a restart restores leases (no double grant)', async () => {
  const Coord = defineMongoCoordinator({ base: class {}, budget: 100 });
  const storage = memory();
  const c1 = new Coord({ storage }, { DB_GLOBAL_BUDGET: '10' });
  const a = await c1.beat(beat(0, 1, { want: 8 }));
  assert.equal(a.lease.granted, 8);
  const c2 = new Coord({ storage }, { DB_GLOBAL_BUDGET: '10' }); // evicted and restarted
  const b = await c2.beat(beat(1, 1, { want: 8 }));
  assert.equal(b.lease.granted, 2, 'the restored lease of pool-0 still counts');
});

test('pool objects: heartbeats flow only with traffic, at most once per beatMs, and carry peers to the Worker', async () => {
  const coord = coordinatorNamespace(defineMongoCoordinator);
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 20 });
  const env = { MONGODB_URI: 'mongodb://x', MONGO_COORDINATOR: coord };
  const a = new Pool({}, env);
  const b = new Pool({}, env);
  const req = (slot) => ({ v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }], from: { pool: 'mongo', slot } });
  for (let i = 0; i < 50; i += 1) await Promise.all([a.execute(req(0)), b.execute(req(1))]);
  const beats = coord.calls.filter((c) => c.method === 'beat').length;
  assert.ok(beats >= 2 && beats <= 12, `${beats} heartbeats for 100 requests: rate limited, not per request`);
  await sleep(25);
  await a.execute(req(0));
  await sleep(5);
  const r = await a.execute(req(0));
  assert.ok(r.load.peers?.some(([slot]) => slot === 1), 'pool-0 replies carry pool-1');
  const quiet = coord.calls.length;
  await sleep(60);
  assert.equal(coord.calls.length, quiet, 'no traffic: no heartbeats (the coordinator can sleep)');
});

test('pool objects: with a budget the lease caps the gate; a coordinator outage never fails a query', async () => {
  const coord = coordinatorNamespace(defineMongoCoordinator, { budget: 3 });
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(), beatMs: 10 });
  const obj = new Pool({}, { MONGODB_URI: 'mongodb://x', MONGO_COORDINATOR: coord });
  const req = { v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: '[{}]' }], from: { pool: 'mongo', slot: 0 } };
  await obj.execute(req);
  await sleep(5);
  const s1 = (await obj.stats()).clusters[0];
  assert.equal(s1.coordinator.granted, 3);
  assert.equal(s1.gate.limit <= 3, true, 'gate capped at the lease');
  coord.down = true;
  for (let i = 0; i < 20; i += 1) {
    assert.equal((await obj.execute(req)).ok, true, 'queries keep working');
    await sleep(2);
  }
  const s2 = (await obj.stats()).clusters[0];
  assert.equal(s2.coordinator.degraded, true);
  assert.equal(s2.coordinator.granted, 3, 'fail open: the last lease is kept');
  coord.down = false;
});

test('end to end: Worker client → pool objects → coordinator, peers steer the router', async () => {
  const coord = coordinatorNamespace(defineMongoCoordinator);
  const Pool = defineMongoObject({ base: class {}, MongoClient: fakeClient(5), beatMs: 5 });
  const instances = new Map();
  const pool = {
    idFromName: (n) => n,
    get(id) {
      if (!instances.has(id)) instances.set(id, new Pool({}, { MONGODB_URI: 'mongodb://x', MONGO_COORDINATOR: coord, POOL_MAX_INFLIGHT: '8' }));
      const o = instances.get(id);
      return new Proxy({}, { get: (_, m) => (m === 'then' ? undefined : async (...a) => structuredClone(await o[m](...structuredClone(a)))) });
    },
  };
  const edge = mongoEdge({ pool, uri: 'mongodb://x', size: 3, hedge: false, shareHints: false });
  const c = edge.db('d').collection('c');
  const results = await Promise.allSettled(Array.from({ length: 200 }, () => c.countDocuments({})));
  assert.equal(results.filter((r) => r.status === 'rejected').length, 0, 'all served (waiting when full)');
  assert.ok(instances.size >= 2, 'spread over several objects');
  assert.ok(coord.calls.some((x) => x.method === 'beat'));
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

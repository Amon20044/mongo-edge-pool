// Elastic connections (2.2): each object's limit grows while calls wait and MongoDB stays fast,
// shrinks when unused, and object 0 shares POOL_MAX_CONNECTIONS (connections per node) as leases.
// The safety property: the connections the pool really holds on a node never exceed the budget,
// while objects wake, grow, shrink, drain and sleep in any order.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AdaptiveLimit } from '../dist/admission/index.js';
import { defineMongoObject, PROTOCOL_VERSION } from '../dist/db/index.js';
import { planElastic, readPoolConfig } from '../dist/index.js';
import { memoryStorage, poolNamespace, rng } from './helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One full window (minSamples 20) of the adaptive limit at its current limit. */
function window(a, { latency = 50, waiting = 0, inFlight = a.limit, overloaded = false } = {}) {
  for (let i = 0; i < 20; i += 1) a.observe({ latencyMs: latency, inFlight, waiting, overloaded });
  return a.limit;
}

test('elastic growth: to the larger of ×1.5 and the measured demand (in flight + waiting), never above the ceiling', () => {
  const a = new AdaptiveLimit({ initial: 8, min: 1, max: 100, burst: 0.5, shrink: 0.75, floor: 8 });
  const seen = [];
  for (let i = 0; i < 8; i += 1) seen.push(window(a, { waiting: 5 }));
  assert.deepEqual(seen, [13, 20, 30, 45, 68, 100, 100, 100], '8 + 5 waiting = 13 beats 8 × 1.5 = 12');
  assert.equal(a.wanted(), 100, 'at the ceiling it wants no more than hardMax');

  // A cold burst: 8 running and 52 waiting reaches 60 in one window, not in five (12, 18, 27, 41, 62).
  const b = new AdaptiveLimit({ initial: 8, min: 1, max: 100, burst: 0.5, shrink: 0.75, floor: 8 });
  assert.equal(window(b, { waiting: 52 }), 60);
  const c = new AdaptiveLimit({ initial: 8, min: 1, max: 40, burst: 0.5 });
  assert.equal(window(c, { waiting: 500 }), 40, 'demand never passes the ceiling');
  assert.equal(c.wanted(), 40);

  // demandCeiling (an object's fair share): one jump stops there, then growth is ×1.5 again.
  const d = new AdaptiveLimit({ initial: 8, min: 1, max: 100, burst: 0.5, demandCeiling: 30 });
  assert.equal(window(d, { waiting: 200 }), 30, 'the jump stops at the fair share');
  assert.equal(window(d, { waiting: 200 }), 45, 'then ×1.5');
  const e = new AdaptiveLimit({ initial: 8, min: 1, max: 100, burst: 0.5, growToDemand: false });
  assert.equal(window(e, { waiting: 200 }), 12, 'growToDemand: false keeps ×1.5 only');
});

test('elastic growth needs waiting calls: a full limit with no queue grows one step', () => {
  const a = new AdaptiveLimit({ initial: 8, max: 100, burst: 0.5 });
  assert.equal(window(a), 9);
  assert.equal(a.wanted(), 9, 'no pressure: wants what it has');
});

test('MongoDB slows down: back off ×0.7, no pressure, and no growth during the cooldown', () => {
  let t = 0;
  const a = new AdaptiveLimit({ initial: 40, max: 100, burst: 0.5, cooldownMs: 5000, now: () => t });
  window(a, { latency: 50 }); // baseline 50 ms, grows to 60
  const before = a.limit;
  window(a, { latency: 400, waiting: 10 });
  assert.equal(a.limit, Math.floor(before * 0.7));
  assert.equal(a.wanted(), a.limit, 'an unhealthy window asks object 0 for nothing more');
  t += 1000;
  const held = a.limit;
  window(a, { latency: 50, waiting: 10 });
  assert.equal(a.limit, held, 'healthy again but inside the cooldown: hold');
  t += 5000;
  assert.ok(window(a, { latency: 50, waiting: 10 }) > held, 'after the cooldown it grows again');
});

test('elastic release: an underused limit shrinks ×0.75, never below the floor or 1.5 × what it used', () => {
  const a = new AdaptiveLimit({ initial: 40, max: 100, burst: 0.5, shrink: 0.75, floor: 8 });
  const seen = [];
  for (let i = 0; i < 7; i += 1) seen.push(window(a, { inFlight: 4 }));
  assert.deepEqual(seen, [30, 22, 16, 12, 9, 8, 8]);
  const b = new AdaptiveLimit({ initial: 40, max: 100, shrink: 0.5, floor: 1 });
  assert.equal(window(b, { inFlight: 18 }), 27, '1.5 × 18 used beats 40 × 0.5');
});

test('capAt is a lease: lowers the limit at once, raises the ceiling only up to hardMax, and jumps while calls wait', () => {
  const a = new AdaptiveLimit({ initial: 8, max: 100, burst: 0.5 });
  a.capAt(4);
  assert.equal(a.limit, 4);
  a.capAt(500);
  assert.equal(a.max, 100, 'never above the executor’s own ceiling (maxPoolSize)');
  assert.equal(a.limit, 4, 'no pressure: grows into the new ceiling window by window');
  window(a, { waiting: 3 });
  const limit = a.limit;
  a.capAt(10);
  a.capAt(60);
  assert.equal(a.limit, Math.min(60, Math.max(limit + 1, Math.ceil(Math.min(limit, 10) * 1.5))), 'pressure: a larger lease is used at once');
  a.reset(8);
  assert.equal(a.limit, 8);
  assert.equal(a.wanted(), 8, 'reset clears the pressure');
});

test('planElastic: the wake share is the uncoordinated split, at most 8; maxPoolSize half the budget, at most 100', () => {
  assert.deepEqual(planElastic({ maxConnections: 500, poolSize: 4 }), { maxPoolSize: 100, wake: 8, wakeCost: 10 });
  assert.deepEqual(planElastic({ maxConnections: 100, poolSize: 4 }), { maxPoolSize: 48, wake: 4, wakeCost: 6 });
  assert.deepEqual(planElastic({ maxConnections: 500, poolSize: 4, objectConnections: 30 }), { maxPoolSize: 30, wake: 8, wakeCost: 10 });
  assert.deepEqual(planElastic({ maxConnections: 40, poolSize: 8 }), { maxPoolSize: 18, wake: 1, wakeCost: 3 });
  assert.equal(readPoolConfig({ POOL_OBJECT_CONNECTIONS: '30' }).objectConnections, 30);
});

const Pool = (options = {}) => defineMongoObject({ base: class {}, MongoClient: class {}, ...options });
const zeroOf = (env) => new (Pool())({ storage: memoryStorage() }, env);
const beat = (slot, want, extra = {}) => ({ pool: 'p', slot, load: { active: 0, limit: 8, queueMs: 0 }, want, ...extra });

test('leases in connections: sleepers keep their wake share, growth only from free room, draining sockets still count', async () => {
  const zero = zeroOf({ POOL_MAX_CONNECTIONS: '100', POOL_RESERVE_CONNECTIONS: '0', POOL_SIZE: '4' }); // wakeCost 6
  const s0 = await zero.coordStats();
  assert.equal(s0.budget, 100);
  assert.equal(s0.unit, 'connections');

  let a = await zero.coordBeat(beat(0, 200));
  assert.equal(a.lease.granted, 100 - 3 * 6, 'alone: everything but 3 wake shares');
  let b = await zero.coordBeat(beat(1, 200));
  assert.equal(b.lease.granted, 6, 'the second object gets the share kept for it, nothing more yet');

  a = await zero.coordBeat(beat(0, 200, { epoch: a.lease.epoch, held: 80 }));
  assert.equal(a.lease.granted, 44, 'object 0 is resized to its fair share: (100 − 2 × 6) ÷ 2');
  b = await zero.coordBeat(beat(1, 200, { epoch: b.lease.epoch, held: 8 }));
  assert.equal(b.lease.granted, 100 - 80 - 12, 'object 0 still holds 80 sockets: they count until they drain');

  a = await zero.coordBeat(beat(0, 200, { epoch: a.lease.epoch, held: 46 }));
  assert.equal(a.lease.granted, 44, 'renewed, unchanged');
  b = await zero.coordBeat(beat(1, 200, { epoch: b.lease.epoch, held: 8 }));
  assert.equal(b.lease.granted, 100 - 46 - 12, 'drained: object 1 grows into the freed room');

  await zero.coordLeave('p', 0, a.lease.epoch);
  b = await zero.coordBeat(beat(1, 200, { epoch: b.lease.epoch, held: 40 }));
  assert.equal(b.lease.granted, 100 - 3 * 6, 'object 0 asleep again: back to a wake share');
});

test('leases: a small shrink is not a new lease (no storage write per heartbeat)', async () => {
  const storage = memoryStorage();
  const zero = new (Pool())({ storage }, { POOL_MAX_CONNECTIONS: '100', POOL_SIZE: '2' });
  const a = await zero.coordBeat(beat(0, 50));
  let puts = 0;
  const put = storage.put.bind(storage);
  storage.put = (...args) => {
    puts += 1;
    return put(...args);
  };
  const again = await zero.coordBeat(beat(0, 45, { epoch: a.lease.epoch }));
  assert.equal(again.lease.granted, 50);
  assert.equal(again.lease.epoch, a.lease.epoch);
  assert.equal(puts, 0);
  const smaller = await zero.coordBeat(beat(0, 20, { epoch: a.lease.epoch }));
  assert.equal(smaller.lease.granted, 20, 'a large drop is applied');
  assert.equal(puts, 1);
});

test('a restarted object 0 counts stored leases for one more TTL, even if their stored expiry passed', async () => {
  const storage = memoryStorage();
  const env = { POOL_MAX_CONNECTIONS: '100', POOL_RESERVE_CONNECTIONS: '0', POOL_SIZE: '2' };
  const first = new (Pool({ coordinator: { leaseTtlMs: 30_000 } }))({ storage }, env);
  await first.coordBeat(beat(0, 80));
  const saved = await storage.get('mep:leases');
  for (const l of Object.values(saved.leases)) l.expiresAt = Date.now() - 1; // renewals were in memory only
  await storage.put('mep:leases', saved);
  const restarted = new (Pool({ coordinator: { leaseTtlMs: 30_000 } }))({ storage }, env);
  const b = await restarted.coordBeat(beat(1, 80));
  assert.equal(b.lease.granted, 100 - 80, 'object 0’s 80 are still counted');
});

for (const seed of [11, 12, 13, 14, 15, 16, 17, 18]) test(`safety under random load (seed ${seed}): connections really open on a node never exceed POOL_MAX_CONNECTIONS`, async () => {
  const random = rng(seed);
  const BUDGET = 120;
  const SIZE = 6;
  const { maxPoolSize, wake } = planElastic({ maxConnections: BUDGET, poolSize: SIZE });
  const zero = zeroOf({ POOL_MAX_CONNECTIONS: String(BUDGET), POOL_SIZE: String(SIZE) });
  const objects = Array.from({ length: SIZE }, () => ({ awake: false, epoch: undefined, cap: wake, sockets: 0, demand: 0 }));
  const open = () => objects.reduce((n, o) => n + (o.awake ? o.sockets + 2 : 0), 0);
  // The driver: sockets open on demand up to the gate's limit, and above it they only close (idle).
  const settle = (o) => {
    const target = Math.min(o.demand, o.cap);
    if (o.sockets < target) o.sockets = target;
    else if (o.sockets > target) o.sockets -= 1;
  };
  for (let step = 0; step < 6000; step += 1) {
    const slot = random.int(0, SIZE - 1);
    const o = objects[slot];
    if (random.bool(0.2)) o.demand = random.int(0, 80);
    if (!o.awake) {
      if (random.bool(0.3)) {
        o.awake = true;
        o.cap = wake; // before its first lease: the wake share object 0 keeps for it
        o.epoch = undefined;
        settle(o);
      }
    } else if (random.bool(0.05)) {
      o.sockets = 0; // the client closes, then the lease goes back
      o.awake = false;
      await zero.coordLeave('p', slot, o.epoch);
    } else if (random.bool(0.5)) {
      const want = Math.min(maxPoolSize, Math.max(o.cap, o.demand)) + 2;
      const r = await zero.coordBeat(beat(slot, want, { held: o.sockets + 2, ...(o.epoch !== undefined ? { epoch: o.epoch } : {}) }));
      o.epoch = r.lease.epoch;
      o.cap = Math.max(1, r.lease.granted - 2);
      settle(o);
    } else {
      settle(o);
    }
    assert.ok(open() <= BUDGET, `seed ${random.seed} step ${step}: ${open()} connections open > ${BUDGET}`);
  }
  // Liveness: with every object awake and busy, each converges near its fair share.
  for (const [slot, o] of objects.entries()) {
    if (!o.awake) {
      o.awake = true;
      o.cap = wake;
      o.epoch = undefined;
    }
    o.demand = maxPoolSize;
    settle(o);
    void slot;
  }
  for (let round = 0; round < 60; round += 1) {
    for (const [slot, o] of objects.entries()) {
      const r = await zero.coordBeat(beat(slot, maxPoolSize + 2, { held: o.sockets + 2, ...(o.epoch !== undefined ? { epoch: o.epoch } : {}) }));
      o.epoch = r.lease.epoch;
      o.cap = Math.max(1, r.lease.granted - 2);
      settle(o);
      assert.ok(open() <= BUDGET);
    }
  }
  const fair = BUDGET / SIZE;
  for (const o of objects) assert.ok(o.cap + 2 >= fair * 0.75 && o.cap + 2 <= fair * 1.25, `share ${o.cap + 2} is not near the fair ${fair}`);
});

/** A MongoClient that emits the driver's pool events, with LIFO socket reuse like the real driver. */
function cmapClient(delayMs, seen) {
  return class {
    constructor() {
      this.listeners = {};
      this.idle = 0;
      this.busy = 0;
      seen.clients.push(this);
    }
    on(event, fn) {
      (this.listeners[event] ??= []).push(fn);
      return this;
    }
    emit(event) {
      for (const fn of this.listeners[event] ?? []) fn({ address: 'node-a.example.net:27017' });
    }
    async connect() {}
    async close() {
      for (let i = 0; i < this.idle + this.busy; i += 1) this.emit('connectionClosed');
      this.idle = 0;
    }
    db() {
      const self = this;
      return {
        collection: () => ({
          countDocuments: async () => {
            if (self.idle > 0) self.idle -= 1;
            else self.emit('connectionCreated');
            self.busy += 1;
            seen.peak = Math.max(seen.peak, self.busy);
            await sleep(delayMs);
            self.busy -= 1;
            self.idle += 1;
            return 0;
          },
        }),
      };
    }
  };
}

// Distinct filters: identical concurrent reads would be consolidated into one (single-flight).
let n = 0;
const req = (slot) => ({ v: PROTOCOL_VERSION, db: 'd', calls: [{ coll: 'c', op: 'countDocuments', args: `[{"i":${(n += 1)}}]` }], from: { pool: 'mongo', slot, base: 'mongo-e' } });

test('an object grows its connections under load inside its lease, and reports real sockets from the driver', async () => {
  const seen = { peak: 0, clients: [] };
  const P = defineMongoObject({ base: class {}, MongoClient: cmapClient(4, seen), beatMs: 5 });
  const pool = poolNamespace(P, { MONGODB_URI: 'mongodb://x', POOL_MAX_CONNECTIONS: '60', POOL_RESERVE_CONNECTIONS: '0', POOL_SIZE: '2' });
  const one = pool.get(pool.idFromName('mongo-e-1'));
  const zero = pool.get(pool.idFromName('mongo-e-0'));
  await one.execute(req(1));
  let s = (await one.stats()).clusters[0];
  assert.deepEqual({ maxPoolSize: s.maxPoolSize, elastic: s.connections.elastic }, { maxPoolSize: 28, elastic: true });
  const startLimit = s.connections.limit;
  assert.ok(startLimit <= planElastic({ maxConnections: 60, poolSize: 2 }).wake || s.coordinator.granted !== null, 'before a lease: the wake share');
  for (let round = 0; round < 40; round += 1) {
    const replies = await Promise.all(Array.from({ length: 40 }, () => one.execute(req(1))));
    assert.ok(replies.every((r) => r.ok || r.busy), 'every call answers or is refused cleanly');
    await sleep(6);
  }
  s = (await one.stats()).clusters[0];
  assert.ok(s.connections.limit > 8, `the limit grew under load (${s.connections.limit})`);
  assert.ok(s.coordinator.granted <= 60, 'the lease is inside the budget');
  assert.ok(seen.peak <= s.maxPoolSize, `the driver never ran more than maxPoolSize at once (${seen.peak})`);
  assert.equal(s.connections.open, seen.clients[0].idle + seen.clients[0].busy, 'sockets counted from the driver’s events');
  const table = (await zero.stats()).pool;
  assert.equal(table.unit, 'connections');
  assert.ok(table.granted <= 60);
});

test('cells: POOL_CELLS splits POOL_MAX_CONNECTIONS, each cell leases only its part, together never more', async () => {
  const config = readPoolConfig({ POOL_MAX_CONNECTIONS: '400', POOL_RESERVE_CONNECTIONS: '0', POOL_CELLS: '4', POOL_SIZE: '8' });
  assert.deepEqual({ cells: config.cells, cellConnections: config.cellConnections, warnings: config.warnings }, { cells: 4, cellConnections: 100, warnings: [] });
  assert.equal(readPoolConfig({ POOL_MAX_CONNECTIONS: '400', POOL_RESERVE_CONNECTIONS: '0' }).cellConnections, 400, 'one cell: the whole budget');
  assert.match(readPoolConfig({ POOL_MAX_CONNECTIONS: '40', POOL_RESERVE_CONNECTIONS: '0', POOL_CELLS: '8', POOL_SIZE: '4' }).warnings.join(), /leaves 5 connections per cell/);
  assert.equal(readPoolConfig({ POOL_CELLS: '65' }).cells, 1, 'out of range: the default, with a warning');

  const seen = { peak: 0, clients: [] };
  const P = defineMongoObject({ base: class {}, MongoClient: cmapClient(4, seen), beatMs: 5 });
  const pool = poolNamespace(P, { MONGODB_URI: 'mongodb://x', POOL_MAX_CONNECTIONS: '60', POOL_RESERVE_CONNECTIONS: '0', POOL_SIZE: '2', POOL_CELLS: '2' });
  const cellReq = (base, slot) => ({ ...req(slot), from: { pool: 'mongo', slot, base, cells: 2 } });
  const a = pool.get(pool.idFromName('mongo-e-1'));
  const b = pool.get(pool.idFromName('mongo-e-c1-1'));
  for (let round = 0; round < 30; round += 1) {
    const replies = await Promise.all([...Array.from({ length: 30 }, () => a.execute(cellReq('mongo-e', 1))), ...Array.from({ length: 30 }, () => b.execute(cellReq('mongo-e-c1', 1)))]);
    assert.ok(replies.every((r) => r.ok || r.busy), JSON.stringify(replies.find((r) => !r.ok && !r.busy)));
    await sleep(6);
  }
  const t0 = (await pool.get(pool.idFromName('mongo-e-0')).stats()).pool;
  const t1 = (await pool.get(pool.idFromName('mongo-e-c1-0')).stats()).pool;
  assert.deepEqual([t0.budget, t1.budget], [30, 30], 'each cell coordinator holds half the budget');
  assert.ok(t0.granted <= 30 && t1.granted <= 30 && t0.granted + t1.granted <= 60, `granted ${t0.granted} + ${t1.granted}`);
  const sa = (await a.stats()).clusters[0];
  const sb = (await b.stats()).clusters[0];
  assert.ok(sa.connections.limit > 8 || sb.connections.limit > 8, 'objects still grow inside their cell');
  assert.ok(sa.maxPoolSize <= 13 && sb.maxPoolSize <= 13, `planned inside the cell's 30 (maxPoolSize ${sa.maxPoolSize})`);
});

test('B1: the coordinator leases budget − reserve (split by cells), never the raw POOL_MAX_CONNECTIONS', async () => {
  const s = await zeroOf({ POOL_MAX_CONNECTIONS: '500', POOL_SIZE: '8' }).coordStats();
  assert.equal(s.budget, 475, 'default reserve 5 % (25) is not leased');
  const c = await zeroOf({ POOL_MAX_CONNECTIONS: '500', POOL_RESERVE_CONNECTIONS: '60', POOL_CELLS: '2', POOL_SIZE: '8' }).coordStats();
  assert.equal(c.budget, 220, '(500 − 60) ÷ 2 cells');
});

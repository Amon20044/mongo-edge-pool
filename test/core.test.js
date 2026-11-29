'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PriorityAdmission, OverloadError, AdaptiveLimit, TokenBuckets, ExecutorRouter, CircuitBreaker, LeaseTable, Gate, isOverloadError } = require('../src');

const tick = () => new Promise((r) => setImmediate(r));
const lanes = [
  { name: 'admin', weight: 8, reserve: 1, strict: true, maxQueue: 10, maxWaitMs: 1000 },
  { name: 'user', weight: 4, maxQueue: 3, maxWaitMs: 1000 },
  { name: 'background', weight: 1, maxQueue: 100, maxWaitMs: 1000 },
];

test('admission never runs more than the limit', async () => {
  const a = new PriorityAdmission({ limit: 3, lanes });
  let running = 0;
  let peak = 0;
  const job = (lane) =>
    a.run(lane, async () => {
      running += 1;
      peak = Math.max(peak, running);
      await tick();
      running -= 1;
    });
  await Promise.all([...Array.from({ length: 20 }, () => job('background')), ...Array.from({ length: 3 }, () => job('user'))]);
  assert.ok(peak <= 3);
  assert.equal(a.inFlight, 0);
});

test('the admin reserve: background work cannot take the last slot', async () => {
  const a = new PriorityAdmission({ limit: 3, lanes });
  const held = [await a.acquire('background'), await a.acquire('background')];
  // A third background request must wait: one slot is reserved for admin.
  let third = false;
  const p = a.acquire('background').then((r) => {
    third = true;
    return r;
  });
  await tick();
  assert.equal(third, false);
  const admin = await a.acquire('admin'); // starts at once
  assert.equal(a.inFlight, 3);
  admin();
  held.forEach((r) => r());
  (await p)();
  assert.equal(third, true);
  assert.equal(a.inFlight, 0);
});

test('strict lanes go first when capacity frees', async () => {
  const a = new PriorityAdmission({ limit: 1, lanes: lanes.map((l) => ({ ...l, reserve: 0 })) });
  const first = await a.acquire('background');
  const order = [];
  const bg = a.acquire('background').then((r) => (order.push('background'), r));
  const ad = a.acquire('admin').then((r) => (order.push('admin'), r));
  first();
  (await ad)();
  (await bg)();
  assert.deepEqual(order, ['admin', 'background']);
});

test('a full queue is refused at once with a Retry-After hint (bounded memory)', async () => {
  const a = new PriorityAdmission({ limit: 2, lanes }); // one slot for user, one reserved for admin
  const held = await a.acquire('user');
  const waiting = [a.acquire('user'), a.acquire('user'), a.acquire('user')];
  await assert.rejects(a.acquire('user'), (e) => e instanceof OverloadError && e.reason === 'queue full' && e.retryAfterMs >= 1000 && e.status === 429);
  held();
  for (const w of waiting) (await w)();
});

test('a wait that runs out is refused, and its slot is not lost', async () => {
  const a = new PriorityAdmission({ limit: 1, lanes: [{ name: 'user', maxQueue: 5, maxWaitMs: 20 }] });
  const held = await a.acquire('user');
  await assert.rejects(a.acquire('user'), (e) => e.reason === 'wait timeout');
  held();
  const again = await a.acquire('user');
  again();
  assert.equal(a.inFlight, 0);
});

test('weights share capacity between busy lanes (deficit round robin)', async () => {
  const a = new PriorityAdmission({ limit: 1, ageAfterMs: 1e9, lanes: [{ name: 'heavy', weight: 3, maxQueue: 1000 }, { name: 'light', weight: 1, maxQueue: 1000 }] });
  const first = await a.acquire('heavy');
  const served = [];
  const jobs = [];
  for (let i = 0; i < 40; i += 1) {
    for (const lane of ['heavy', 'light']) {
      jobs.push(
        a.acquire(lane).then((r) => {
          served.push(lane);
          setImmediate(r);
        })
      );
    }
  }
  first();
  await Promise.all(jobs);
  const firstHalf = served.slice(0, 40);
  const heavy = firstHalf.filter((x) => x === 'heavy').length;
  assert.ok(heavy >= 25 && heavy <= 35, `heavy got ${heavy} of 40 (weight 3:1)`);
});

test('aging: a long-waiting low-priority request is served before newer high-priority ones', async () => {
  let now = 0;
  const a = new PriorityAdmission({ limit: 1, ageAfterMs: 100, now: () => now, lanes: [{ name: 'user', weight: 100, maxQueue: 100, maxWaitMs: 1e9 }, { name: 'background', weight: 1, maxQueue: 100, maxWaitMs: 1e9 }] });
  const held = await a.acquire('user');
  const order = [];
  const bg = a.acquire('background').then((r) => (order.push('background'), r));
  now = 500;
  const users = [a.acquire('user').then((r) => (order.push('user'), r))];
  held();
  (await bg)();
  for (const u of users) (await u)();
  assert.equal(order[0], 'background');
});

test('adaptive limit: overload backs off at once, health grows it slowly, within bounds', () => {
  let now = 0;
  const al = new AdaptiveLimit({ initial: 10, min: 2, max: 20, minSamples: 5, cooldownMs: 1000, now: () => now });
  for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 10, inFlight: 10 });
  assert.equal(al.limit, 11, 'healthy and used: +1');
  for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 10, inFlight: 11, overloaded: i === 0 });
  assert.equal(al.limit, 7, 'an overload error: x0.7');
  for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 10, inFlight: 7 });
  assert.equal(al.limit, 7, 'cooldown after a decrease');
  now = 2000;
  for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 10, inFlight: 7 });
  assert.equal(al.limit, 8);
  for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 100, inFlight: 8 });
  assert.equal(al.limit, 5, 'latency far above the baseline: back off');
  for (let k = 0; k < 10; k += 1) for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 1000, overloaded: true });
  assert.equal(al.limit, 2, 'never below min');
});

test('adaptive limit does not grow while the limit is not being used', () => {
  const al = new AdaptiveLimit({ initial: 10, max: 50, minSamples: 5, cooldownMs: 0 });
  for (let k = 0; k < 10; k += 1) for (let i = 0; i < 5; i += 1) al.observe({ latencyMs: 5, inFlight: 2 });
  assert.equal(al.limit, 10);
});

test('overload error classification', () => {
  assert.ok(isOverloadError({ name: 'MongoWaitQueueTimeoutError' }));
  assert.ok(isOverloadError({ code: 462 }));
  assert.ok(isOverloadError({ message: 'Too many connections' }));
  assert.ok(!isOverloadError({ code: 11000, message: 'duplicate key' }));
});

test('token buckets: each lane keeps its share, spare capacity is borrowed', () => {
  let now = 0;
  const b = new TokenBuckets({ ratePerSec: 100, lanes: [{ name: 'admin', weight: 1 }, { name: 'bulk', weight: 1 }], now: () => now });
  let bulk = 0;
  while (b.take('bulk').ok) bulk += 1;
  assert.equal(bulk, 50, 'its own burst only: admin is idle but its tokens are not spare yet');
  assert.ok(b.take('admin').ok, 'admin keeps its share');
  now = 1000; // a second later admin was idle: its overflow becomes spare
  let more = 0;
  while (b.take('bulk').ok) more += 1;
  assert.ok(more > 50 && more <= 100, `bulk borrowed spare: ${more}`);
  const r = b.take('bulk');
  assert.equal(r.ok, false);
  assert.ok(r.waitMs > 0);
});

test('router: keys stick to an executor, move only when it is down, and load picks the lighter one', async () => {
  let now = 0;
  const r = new ExecutorRouter({ executors: ['e1', 'e2', 'e3', 'e4'], breaker: { failureThreshold: 2, openMs: 1000 }, now: () => now });
  const keys = Array.from({ length: 400 }, (_, i) => `k${i}`);
  const before = new Map(keys.map((k) => [k, r.forKey(k)]));
  const counts = {};
  for (const e of before.values()) counts[e] = (counts[e] || 0) + 1;
  assert.ok(Object.values(counts).every((n) => n > 60), `balanced: ${JSON.stringify(counts)}`);
  for (let i = 0; i < 2; i += 1) await assert.rejects(r.run(async () => Promise.reject(new Error('x')), { key: keys.find((k) => before.get(k) === 'e2') }));
  const after = new Map(keys.map((k) => [k, r.forKey(k)]));
  for (const k of keys) {
    if (before.get(k) !== 'e2') assert.equal(after.get(k), before.get(k), 'keys of healthy executors do not move');
    else assert.notEqual(after.get(k), 'e2');
  }
  now = 1500; // half open: one trial, a success closes it
  assert.equal(r.get('e2').breaker.state, 'half-open');
  await r.run(async () => 'ok', { key: keys.find((k) => before.get(k) === 'e2') });
  assert.equal(r.get('e2').breaker.state, 'closed');
});

test('circuit breaker lets one trial through when half open', () => {
  let now = 0;
  const b = new CircuitBreaker({ failureThreshold: 1, openMs: 100, now: () => now });
  b.failure();
  assert.equal(b.allow(), false);
  now = 200;
  assert.equal(b.allow(), true);
  assert.equal(b.allow(), false, 'only one trial at a time');
  b.failure();
  assert.equal(b.state, 'open');
});

test('leases: the sum granted never exceeds the budget; expired and stale leases are reclaimed', () => {
  let now = 0;
  const t = new LeaseTable({ budget: 10, ttlMs: 1000, maxBlock: 6, now: () => now });
  const a = t.grant('a', 8);
  assert.equal(a.granted, 6, 'capped by maxBlock');
  const b = t.grant('b', 8);
  assert.equal(b.granted, 4, 'only what is free');
  assert.equal(t.granted(), 10);
  assert.equal(t.grant('c', 1).granted, 0);
  now = 500;
  assert.ok(t.renew('a', a.epoch));
  now = 1200; // b did not renew: reclaimed
  assert.equal(t.granted(), 6);
  assert.equal(t.renew('b', b.epoch), false, 'a stale executor must ask again');
  const c = t.grant('c', 8);
  assert.equal(c.granted, 4);
  assert.ok(t.granted() <= 10);
});

test('gate: rate budget refuses before queueing; the work runs inside admission', async () => {
  let now = 0;
  const g = new Gate({ lanes: [{ name: 'user', weight: 1, maxQueue: 10 }], limit: 2, opsPerSec: 2, now: () => now });
  assert.equal(await g.run('user', async () => 'a'), 'a');
  assert.equal(await g.run('user', async () => 'b'), 'b');
  await assert.rejects(g.run('user', async () => 'c'), (e) => e instanceof OverloadError && e.reason === 'rate');
  now = 1000;
  assert.equal(await g.run('user', async () => 'd'), 'd');
});

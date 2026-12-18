import test from 'node:test';
import assert from 'node:assert/strict';
import { PriorityAdmission, OverloadError, AdaptiveLimit, TokenBuckets, ExecutorRouter, CircuitBreaker, LeaseTable, Gate, isOverloadError, isConnectionError } from '../dist/admission/index.js';

const tick = () => new Promise((r) => setImmediate(r));
const lanes = [
  { name: 'admin', weight: 8, reserve: 1, strict: true, maxQueue: 10, maxWaitMs: 1000 },
  { name: 'user', weight: 4, maxQueue: 3, maxWaitMs: 1000 },
  { name: 'background', weight: 1, maxQueue: 100, maxWaitMs: 1000 },
];

test('admission never runs more than the limit', async () => {
  // Long waits: this checks the limit, not timing, so a slow machine must not time it out.
  const a = new PriorityAdmission({ limit: 3, lanes: lanes.map((l) => ({ ...l, maxQueue: 100, maxWaitMs: 60_000 })) });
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

// Regression: a lease must cap the adaptive limit too, or the next adaptive step can take the gate
// back above the lease (it used to lower only the ceiling).
test('LeaseClient caps the gate and its adaptive limit at the granted permits', async () => {
  const { LeaseClient } = await import('../dist/admission/index.js');
  let t = 0;
  const now = () => t;
  const gate = new Gate({ limit: { initial: 32, min: 1, max: 64 }, now });
  const coordinator = {
    grant: async () => ({ granted: 6, expiresAt: t + 30000, epoch: 1 }),
    renew: async () => true,
    release: async () => true,
  };
  const client = new LeaseClient({ coordinator, executor: 'pool-0', want: 32, gate, now });
  await client.ensure();
  assert.equal(gate.admission.limit, 6);
  assert.equal(gate.adaptive.limit, 6);
  assert.equal(gate.adaptive.max, 6);
  // An overloaded window shrinks from the lease, never from the old limit of 32.
  for (let i = 0; i < 20; i += 1) gate.adaptive.observe({ latencyMs: 5, overloaded: true });
  assert.ok(gate.admission.limit <= 6, `limit ${gate.admission.limit} must stay within the lease`);
});

// Regression: Cloudflare allows RPC only on classes that extend DurableObject, so the coordinator
// must accept that base class and call it with (ctx, env).
test('createLeaseCoordinator extends the given base class and keeps leases in storage', async () => {
  const { createLeaseCoordinator } = await import('../dist/admission/index.js');
  const seen = [];
  class FakeDurableObject {
    constructor(ctx, env) {
      seen.push([ctx, env]);
    }
  }
  const data = new Map();
  const ctx = { storage: { get: async (k) => data.get(k), put: async (k, v) => void data.set(k, v) } };
  const Coordinator = createLeaseCoordinator({ base: FakeDurableObject, budget: 10, maxBlock: 4 });
  const c = new Coordinator(ctx, {});
  assert.ok(c instanceof FakeDurableObject);
  assert.equal(seen.length, 1);
  const a = await c.grant('pool-0', 8);
  assert.equal(a.granted, 4);
  const b = await c.grant('pool-1', 8);
  assert.equal(b.granted, 4);
  assert.equal((await c.grant('pool-2', 8)).granted, 2);
  // A new instance (after a restart) reads the same leases back from storage.
  const again = new Coordinator(ctx, {});
  assert.equal((await again.stats()).granted, 10);
  assert.equal(await again.renew('pool-0', a.epoch), true);
});

// Regression: with the default lanes the admin lane reserves 2 slots, so a limit of 2 used to leave
// the user lane 0 usable slots: every user request waited out maxWaitMs on an idle gate. A small
// lease makes such limits normal, so reserves must never take the last slot.
test('reserves never starve the lower lanes when the limit is small', async () => {
  for (const limit of [1, 2]) {
    const admission = new PriorityAdmission({ limit });
    const release = await Promise.race([
      admission.acquire('user'),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`user lane starved at limit ${limit}`)), 200)),
    ]);
    release();
  }
  // The reserve still works when there is room for it: with limit 4, users get 2 and admin keeps 2.
  const admission = new PriorityAdmission({ limit: 4 });
  const a = await admission.acquire('user');
  const b = await admission.acquire('user');
  let third = false;
  admission.acquire('user', { timeoutMs: 50 }).then(() => (third = true), () => {});
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(third, false, 'the third user request waits: 2 slots are held for admin');
  const admin = await admission.acquire('admin');
  admin();
  a();
  b();
});

test('gate: connection refusals are not a latency signal; holdAt caps under the lease and lifts by itself', async () => {
  let t = 0;
  const gate = new Gate({ limit: { initial: 20, min: 1, max: 40, minSamples: 5, windowMs: 1000 }, now: () => t });
  const refused = Object.assign(new Error('read ECONNRESET'), { name: 'MongoNetworkError' });
  // Fast successes set the baseline, then a burst of refusals that took long: the limit must not back off.
  for (let i = 0; i < 5; i++) await gate.run('user', async () => 'ok');
  for (let i = 0; i < 10; i++) {
    await assert.rejects(gate.run('user', async () => { t += 500; throw refused; }));
  }
  assert.equal(gate.adaptive.limit, 20, 'refusals did not collapse the limit');
  assert.equal(gate.connectionErrors, 10);
  assert.ok(isConnectionError(Object.assign(new Error('x'), { name: 'MongoPoolClearedError' })));
  assert.ok(!isConnectionError(Object.assign(new Error('x'), { name: 'MongoNetworkTimeoutError' })), 'a timeout is latency, not a refusal');

  gate.capAt(30);
  gate.holdAt(12, 15_000);
  assert.equal(gate.held(), 12);
  assert.equal(gate.stats().limit, 12, 'the hold binds under the lease');
  gate.capAt(8);
  assert.equal(gate.stats().limit, 8, 'a smaller lease still binds during a hold');
  gate.capAt(30);
  t += 15_001;
  await gate.run('user', async () => 'ok');
  assert.equal(gate.held(), null, 'the hold lifted by itself');
  assert.ok(gate.adaptive.max === 30, 'back under the lease alone');
});

// A stream of completions: `ms` apart, `latencyMs` each, for `forMs` (windows close every 5 samples).
function stream(al, clock, { latencyMs, ms, forMs, inFlight = () => al.limit, ...extra }) {
  for (let elapsed = 0; elapsed < forMs; elapsed += ms) {
    clock.now += ms;
    al.observe({ latencyMs, inFlight: inFlight(), ...extra });
  }
}

test('adaptive: an unhelpful latency cut is undone and the limit holds (CPU-bound object)', () => {
  const clock = { now: 0 };
  const al = new AdaptiveLimit({ initial: 12, min: 1, max: 64, minSamples: 5, cooldownMs: 1000, now: () => clock.now });
  stream(al, clock, { latencyMs: 2, ms: 10, forMs: 50, inFlight: () => 0 }); // baseline 2 ms
  const start = al.limit;
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 50 }); // the object's CPU: p90 60 ms, far above 2 × 2 + 5
  const cut = al.limit;
  assert.equal(cut, Math.floor(start * 0.7), 'first latency cut is a test');
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 990 });
  assert.equal(al.limit, cut, 'at most one latency cut per windowMs: no cascade from small windows');
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 50 }); // the judgement: latency did not improve
  assert.equal(al.limit, start, 'undone');
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 1500, waiting: 50 });
  assert.equal(al.limit, start, 'holds during the mute: no spiral toward min, no growth');
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 50, overloaded: true });
  assert.equal(al.limit, Math.floor(start * 0.7), 'an overload error still cuts during the mute');
});

test('adaptive: during the mute a throttled database neither grows nor cuts the limit', () => {
  const clock = { now: 0 };
  const al = new AdaptiveLimit({ initial: 12, min: 1, max: 64, minSamples: 5, cooldownMs: 1000, now: () => clock.now });
  stream(al, clock, { latencyMs: 2, ms: 10, forMs: 50, inFlight: () => 0 });
  stream(al, clock, { latencyMs: 900, ms: 10, forMs: 50 }); // throttle cooldowns
  stream(al, clock, { latencyMs: 900, ms: 10, forMs: 1050 }); // a second later: no better, undone
  assert.equal(al.limit, 12);
  stream(al, clock, { latencyMs: 2, ms: 10, forMs: 50, waiting: 50 }); // a fast window between cooldowns
  stream(al, clock, { latencyMs: 900, ms: 10, forMs: 500, waiting: 50 });
  assert.equal(al.limit, 12, 'no growth on fast windows, no cut on slow ones');
});

test('adaptive: a latency cut that helps keeps cutting, once per windowMs (real concurrency-driven latency)', () => {
  const clock = { now: 0 };
  const al = new AdaptiveLimit({ initial: 20, min: 1, max: 64, minSamples: 5, cooldownMs: 1000, now: () => clock.now });
  stream(al, clock, { latencyMs: 2, ms: 10, forMs: 50, inFlight: () => 0 });
  stream(al, clock, { latencyMs: 90, ms: 10, forMs: 50 });
  assert.equal(al.limit, 14);
  stream(al, clock, { latencyMs: 60, ms: 10, forMs: 1050 }); // better by more than 10%, still slow: judged a second later
  assert.equal(al.limit, 9, 'cut again');
  stream(al, clock, { latencyMs: 40, ms: 10, forMs: 1050 });
  assert.equal(al.limit, 6, 'and again: each cut lowered latency');
});

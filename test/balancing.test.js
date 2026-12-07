// Load balancing and coordination, tested the way a problem setter would: exact counts for the
// deterministic regimes, adversarial inputs for the merges, and a randomized invariant check.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverflowRouter } from '../dist/index.js';
import { Gate, LeaseClient } from '../dist/admission/index.js';
import { rng } from './helpers.js';

function routerAt(size, opts = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms) => (t += ms) };
  const router = createOverflowRouter({ size, retryBudget: false, warmRatio: 1, now: clock.now, ...opts });
  return { router, clock };
}
const load = (ratio, limit = 1000) => ({ active: Math.round(ratio * limit), limit, queueMs: 0 });
const firsts = (router, n) => {
  const count = new Map();
  for (let i = 0; i < n; i += 1) {
    const f = router.order()[0];
    count.set(f, (count.get(f) ?? 0) + 1);
  }
  return count;
};

test('fill first: below rampRatio every call goes to pool-0', () => {
  const { router } = routerAt(4);
  router.observeLoad(0, load(0.59), false);
  assert.deepEqual([...firsts(router, 1000)], [[0, 1000]]);
});

test('ramp: the share sent to the next object is exactly how far pool-0 is into the band', () => {
  // band 0.6 → 0.85; at 0.725 (halfway) exactly every second call spills; at 0.8 exactly 80%.
  for (const [ratio, expected] of [
    [0.6, 0],
    [0.725, 500],
    [0.8, 800],
  ]) {
    const { router } = routerAt(3);
    router.observeLoad(0, load(ratio), false);
    const c = firsts(router, 1000);
    assert.equal(c.get(1) ?? 0, expected, `ratio ${ratio}`);
    assert.equal((c.get(0) ?? 0) + (c.get(1) ?? 0), 1000, 'only the first two objects are used while ramping');
  }
});

test('ramp spreads evenly: never two spills in a row at 50%', () => {
  const { router } = routerAt(2);
  router.observeLoad(0, load(0.725), false);
  let prev = -1;
  for (let i = 0; i < 200; i += 1) {
    const f = router.order()[0];
    assert.ok(!(f === 1 && prev === 1), `call ${i}: two spills in a row`);
    prev = f;
  }
});

test('saturation: smooth weighted round robin by free capacity, exact counts', () => {
  const { router } = routerAt(3);
  router.observeLoad(0, load(0.6), false); // weight 40
  router.observeLoad(1, load(0.7), false); // weight 30
  router.observeLoad(2, load(0.8), false); // weight 20
  const c = firsts(router, 90 * 10);
  assert.deepEqual([c.get(0), c.get(1), c.get(2)], [400, 300, 200]);
});

test('saturation: the most loaded object never gets two picks in a row (smoothness)', () => {
  const { router } = routerAt(3);
  router.observeLoad(0, load(0.6), false);
  router.observeLoad(1, load(0.6), false);
  router.observeLoad(2, load(0.84), false);
  let prev = -1;
  for (let i = 0; i < 500; i += 1) {
    const f = router.order()[0];
    assert.ok(!(f === 2 && prev === 2));
    prev = f;
  }
});

test('stale reports do not count as saturation', () => {
  const { router, clock } = routerAt(2, { freshMs: 5000 });
  router.observeLoad(0, load(0.7), false);
  router.observeLoad(1, load(0.7), false);
  clock.advance(6000);
  // Stale: pool-0 is treated as unloaded, so fill first applies again.
  assert.deepEqual([...firsts(router, 100)], [[0, 100]]);
});

test('every object busy: the order rotates, so retries spread across the pool', () => {
  const { router } = routerAt(4);
  for (let i = 0; i < 4; i += 1) router.observeLoad(i, load(1), true);
  const seen = new Set();
  for (let i = 0; i < 4; i += 1) seen.add(router.order()[0]);
  assert.equal(seen.size, 4);
});

test('busy objects go last; free ones keep their order', () => {
  const { router } = routerAt(4);
  router.observeLoad(1, load(0.9), false);
  assert.deepEqual(router.order(), [0, 2, 3, 1]);
});

test('snapshot and merge share busy hints; the later expiry wins; junk is ignored', () => {
  const a = routerAt(4);
  const b = routerAt(4);
  a.router.observeLoad(2, null, true);
  b.router.merge(a.router.snapshot());
  assert.deepEqual(b.router.order().slice(-1), [2]);
  b.router.merge([
    [-1, 9e15],
    [4, 9e15],
    [1.5, 9e15],
    [0, NaN],
    [0, -5],
  ]);
  assert.deepEqual(b.router.order(), [0, 1, 3, 2]);
  b.clock.advance(5000);
  assert.deepEqual(b.router.order(), [0, 1, 2, 3], 'hints expire');
});

test('observePeers: a relayed load never sets a busy hint (the object may have drained)', () => {
  const { router } = routerAt(3);
  router.observePeers([[1, 0.95, 100]]);
  assert.deepEqual(router.order(), [0, 1, 2]);
});

test('observePeers: a newer relay updates the load but never clears a busy hint from a reply', () => {
  const { router, clock } = routerAt(3, { hintTtlMs: 2000 });
  router.observeLoad(2, load(0.9), false);
  clock.advance(10);
  router.observePeers([[2, 0.1, 0]]);
  assert.equal(router.order().at(-1), 2, 'still busy until its own hint expires');
  clock.advance(2000);
  assert.deepEqual(router.order(), [0, 1, 2]);
});

test('observePeers: stale, older, out-of-range and NaN reports are ignored', () => {
  const { router } = routerAt(3, { freshMs: 5000 });
  router.observeLoad(0, load(0.7), false);
  router.observeLoad(1, load(0.2), false);
  router.observePeers([
    [1, 0.7, 6000], // stale
    [9, 0.99, 0], // out of range
    [2, Number.NaN, 0],
  ]);
  router.observePeers([[1, 0.9, 1]]); // older than pool-1's own reply (age 1 ms > 0): ignored
  const c = firsts(router, 100);
  assert.equal((c.get(0) ?? 0) + (c.get(1) ?? 0), 100, 'not saturated: the ramp uses only the first two');
  assert.ok((c.get(1) ?? 0) > 0 && (c.get(1) ?? 0) < 50, 'pool-0 at 0.7 spills a minority');
});

test('peers make saturation visible to an isolate that only talked to one object', () => {
  const { router } = routerAt(3);
  router.observeLoad(0, load(0.7), false);
  router.observePeers([
    [1, 0.7, 10],
    [2, 0.7, 10],
  ]);
  const c = firsts(router, 300);
  assert.deepEqual([c.get(0), c.get(1), c.get(2)], [100, 100, 100]);
});

test('fuzz: order() is always a permutation of 0..size-1', () => {
  const random = rng(42).next;
  for (let round = 0; round < 200; round += 1) {
    const size = 1 + Math.floor(random() * 12);
    const { router, clock } = routerAt(size, { rampRatio: random(), busyRatio: 0.5 + random() / 2 });
    for (let step = 0; step < 100; step += 1) {
      const r = random();
      if (r < 0.4) router.observeLoad(Math.floor(random() * size), load(random()), random() < 0.1);
      else if (r < 0.5) router.observePeers([[Math.floor(random() * size), random(), Math.floor(random() * 6000)]]);
      else if (r < 0.55) router.merge([[Math.floor(random() * size), 1_000_000 + random() * 10_000]]);
      else clock.advance(Math.floor(random() * 500));
      const o = router.order();
      assert.equal(o.length, size);
      assert.deepEqual([...o].sort((x, y) => x - y), Array.from({ length: size }, (_, i) => i));
    }
  }
});

// ── LeaseClient: fail open ───────────────────────────────────────────────────────────────────────

function coordinatorStub() {
  const s = { up: true, grants: 0, renews: 0, hang: false };
  const fail = () => Promise.reject(new Error('coordinator unreachable'));
  return Object.assign(s, {
    async grant(executor, want) {
      s.grants += 1;
      if (!s.up) return fail();
      return { granted: Math.min(want, 6), epoch: s.grants, expiresAt: now() + 30_000 };
    },
    async renew() {
      s.renews += 1;
      if (s.hang) return new Promise(() => {});
      if (!s.up) return fail();
      return true;
    },
    async release() {},
  });
}
let clockT = 0;
const now = () => clockT;

test('LeaseClient: a coordinator outage falls back to 1 permit, backs off, and recovers', async () => {
  clockT = 0;
  const gate = new Gate({ limit: 16 });
  const coord = coordinatorStub();
  coord.up = false;
  const lease = new LeaseClient({ coordinator: coord, executor: 'pool-0', want: 8, gate, now, failOpen: { retryMs: 1000 } });
  assert.equal(await lease.ensure(), null, 'no throw: fails open');
  assert.equal(lease.degraded, true);
  assert.equal(gate.stats().limit, 1, 'fallback permits');
  await lease.ensure();
  await lease.ensure();
  assert.equal(coord.grants, 1, 'backing off: no second call inside retryMs');
  clockT += 1000;
  await lease.ensure();
  assert.equal(coord.grants, 2);
  clockT += 1999; // the backoff doubled to 2000
  await lease.ensure();
  assert.equal(coord.grants, 2);
  coord.up = true;
  clockT += 1;
  const l = await lease.ensure();
  assert.equal(l.granted, 6);
  assert.equal(lease.degraded, false);
  assert.equal(gate.stats().limit, 6);
});

test('LeaseClient: renewal near the end runs in the background and never blocks the caller', async () => {
  clockT = 0;
  const coord = coordinatorStub();
  const lease = new LeaseClient({ coordinator: coord, executor: 'pool-0', want: 4, now, renewBeforeMs: 10_000 });
  await lease.ensure();
  coord.hang = true; // the coordinator stops answering
  clockT = 25_000; // 5 s left: due for renewal
  const result = await Promise.race([lease.ensure(), new Promise((r) => setTimeout(() => r('blocked'), 50))]);
  assert.notEqual(result, 'blocked');
  assert.equal(result.granted, 4, 'still serving on the current lease');
  assert.equal(coord.renews, 1);
  await lease.ensure();
  assert.equal(coord.renews, 1, 'one renewal in flight (single flight)');
});

test('LeaseClient: failOpen false throws', async () => {
  clockT = 0;
  const coord = coordinatorStub();
  coord.up = false;
  const lease = new LeaseClient({ coordinator: coord, executor: 'x', want: 1, now, failOpen: false });
  await assert.rejects(lease.ensure(), /unreachable/);
});

test('LeaseClient: an outage with a valid lease keeps it until it expires', async () => {
  clockT = 0;
  const gate = new Gate({ limit: 16 });
  const coord = coordinatorStub();
  const lease = new LeaseClient({ coordinator: coord, executor: 'p', want: 8, gate, now });
  await lease.ensure();
  coord.up = false;
  clockT = 25_000;
  assert.equal((await lease.ensure()).granted, 6);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(lease.degraded, true);
  assert.equal(gate.stats().limit, 6, 'not cut while the lease is valid');
  clockT = 31_000; // expired; retry is due after the backoff
  assert.equal(await lease.ensure(), null);
  assert.equal(gate.stats().limit, 1);
});

// Contest-style tests for the core algorithms: randomized inputs from a fixed seed, checked against
// brute-force oracles, plus the edge cases a problem setter would try (n = 1, all equal, sorted,
// reverse sorted, duplicates, empty, extremes) and invariants checked after every step.
// Replay a failure with SEED=<n> npm test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectKth, quantile, MinHeap, Fifo, LatencyHistogram, SojournMonitor, SingleFlight, Batcher, RetryBudget, Semaphore, LeaseTable, PriorityAdmission, AdaptiveLimit, ExecutorRouter } from '../dist/admission/index.js';
import { planConnections, parseLoad, formatLoad, createOverflowRouter } from '../dist/index.js';
import { rng, manualClock } from './helpers.js';

const sorted = (a) => [...a].sort((x, y) => x - y);

// ── selectKth / quantile ──────────────────────────────────────────────────────────────────────────

test('selectKth matches sorting on adversarial and random arrays, for every k', () => {
  const r = rng();
  const shapes = [
    (n) => Array.from({ length: n }, () => r.int(-1e6, 1e6)), // random
    (n) => Array.from({ length: n }, () => r.int(0, 3)), // heavy duplicates
    (n) => Array.from({ length: n }, () => 7), // all equal
    (n) => Array.from({ length: n }, (_, i) => i), // sorted
    (n) => Array.from({ length: n }, (_, i) => n - i), // reverse sorted
    (n) => Array.from({ length: n }, (_, i) => (i % 2 ? i : -i)), // zigzag
    (n) => Array.from({ length: n }, () => r.next() * 1e-9), // tiny floats
  ];
  for (const make of shapes) {
    for (const n of [1, 2, 3, 5, 8, 17, 64, 101]) {
      const input = make(n);
      const oracle = sorted(input);
      for (let k = 0; k < n; k += 1) assert.equal(selectKth([...input], k), oracle[k], `n=${n} k=${k}`);
    }
  }
});

test('selectKth rejects an empty array and k out of range; quantile uses nearest rank', () => {
  assert.throws(() => selectKth([], 0), RangeError);
  assert.throws(() => selectKth([1, 2], -1), RangeError);
  assert.throws(() => selectKth([1, 2], 2), RangeError);
  assert.equal(quantile([5], 0.9), 5);
  assert.equal(quantile(Array.from({ length: 10 }, (_, i) => i + 1), 0.9), 10);
  assert.equal(quantile(Array.from({ length: 100 }, (_, i) => i + 1), 0.9), 91);
});

test('selectKth is linear-time in practice: 200,000 elements, sorted input, well under a sort', () => {
  const n = 200_000;
  const a = Array.from({ length: n }, (_, i) => i); // the classic worst case for a naive pivot
  const t0 = performance.now();
  assert.equal(selectKth(a, Math.floor(n * 0.9)), Math.floor(n * 0.9));
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
});

// ── MinHeap ───────────────────────────────────────────────────────────────────────────────────────

test('MinHeap matches a sorted-array oracle under random push/pop/filter sequences', () => {
  const r = rng();
  for (let round = 0; round < 50; round += 1) {
    const heap = new MinHeap();
    let oracle = [];
    for (let step = 0; step < 400; step += 1) {
      const roll = r.next();
      if (roll < 0.55) {
        const k = r.int(-50, 50); // many duplicate keys
        heap.push(k, k);
        oracle.push(k);
      } else if (roll < 0.95) {
        oracle = sorted(oracle);
        assert.equal(heap.peekKey(), oracle[0]);
        assert.equal(heap.pop(), oracle.shift());
      } else {
        const cut = r.int(-50, 50);
        heap.filter((k) => k >= cut);
        oracle = oracle.filter((k) => k >= cut);
      }
      assert.equal(heap.size, oracle.length);
    }
  }
  assert.equal(new MinHeap().pop(), undefined);
});

// ── Fifo ──────────────────────────────────────────────────────────────────────────────────────────

test('Fifo matches an array oracle across compactions', () => {
  const r = rng();
  const q = new Fifo();
  const oracle = [];
  for (let i = 0; i < 20_000; i += 1) {
    if (r.bool(0.6)) {
      q.push(i);
      oracle.push(i);
    } else {
      assert.equal(q.shift(), oracle.shift());
    }
    assert.equal(q.length, oracle.length);
    assert.equal(q.peek(), oracle[0]);
  }
  q.dropWhile((x) => x % 2 === 0 || x > -1); // drops everything
  assert.equal(q.length, 0);
  assert.equal(q.shift(), undefined);
});

// ── LatencyHistogram ──────────────────────────────────────────────────────────────────────────────

test('LatencyHistogram quantiles stay within the 5% relative error bound of the exact quantile', () => {
  const r = rng();
  const distributions = {
    uniform: () => 1 + r.next() * 99,
    exponential: () => -Math.log(1 - r.next()) * 20,
    bimodal: () => (r.bool(0.9) ? 5 + r.next() : 500 + r.next() * 50),
    heavyTail: () => 1 / Math.max(1e-4, r.next()),
  };
  for (const [name, draw] of Object.entries(distributions)) {
    const h = new LatencyHistogram({ halfLife: 1e9 }); // no decay: compare against all samples
    const samples = Array.from({ length: 20_000 }, draw);
    for (const s of samples) h.record(s);
    const exact = sorted(samples);
    for (const q of [0.5, 0.9, 0.95, 0.99]) {
      const truth = exact[Math.min(exact.length - 1, Math.floor(q * exact.length))];
      const est = h.quantile(q);
      assert.ok(est >= truth * 0.999 && est <= truth * 1.05 * 1.001 + 0.05, `${name} q=${q}: estimate ${est} vs exact ${truth}`);
    }
  }
});

test('LatencyHistogram: empty → fallback, clamps out-of-range values, ignores junk, and decays toward recent data', () => {
  const h = new LatencyHistogram({ halfLife: 100 });
  assert.equal(h.quantile(0.95, 42), 42);
  for (const junk of [NaN, -1, Infinity, -Infinity]) h.record(junk);
  assert.equal(h.count, 0);
  h.record(0);
  h.record(1e9);
  assert.equal(h.count, 2);
  // Old regime: 10 ms. New regime: 200 ms. After enough half-lives the p50 follows the new regime.
  const d = new LatencyHistogram({ halfLife: 100 });
  for (let i = 0; i < 1000; i += 1) d.record(10);
  for (let i = 0; i < 1000; i += 1) d.record(200);
  assert.ok(d.quantile(0.5) > 150, `p50 ${d.quantile(0.5)} should follow the recent 200 ms`);
});

// ── SojournMonitor (CoDel) ────────────────────────────────────────────────────────────────────────

test('SojournMonitor detects a standing queue only when a whole interval stays above target', () => {
  const clock = manualClock();
  const m = new SojournMonitor({ targetMs: 10, intervalMs: 100, now: clock.now });
  // A burst that drains: one fast admission in the interval keeps the queue healthy.
  for (let t = 0; t < 100; t += 10) {
    m.record(t === 50 ? 0 : 40);
    clock.advance(10);
  }
  assert.equal(m.overloaded(), false, 'a drained burst is not a standing queue');
  // A standing queue: every wait in the interval exceeds the target.
  for (let t = 0; t < 100; t += 10) {
    m.record(25);
    clock.advance(10);
  }
  assert.equal(m.overloaded(), true);
  assert.ok(m.delayMs > 10);
  // Silence for two intervals: the queue cannot still be standing.
  clock.advance(250);
  assert.equal(m.overloaded(), false);
});

// ── SingleFlight ──────────────────────────────────────────────────────────────────────────────────

test('SingleFlight: N concurrent identical calls run once, keys stay separate, errors are shared then cleared', async () => {
  const sf = new SingleFlight();
  let runs = 0;
  const slow = (v) => async () => {
    runs += 1;
    await new Promise((r) => setTimeout(r, 5));
    return v;
  };
  const results = await Promise.all([...Array.from({ length: 100 }, () => sf.run('a', slow('A'))), sf.run('b', slow('B'))]);
  assert.equal(runs, 2);
  assert.equal(results.filter((x) => x === 'A').length, 100);
  assert.equal(sf.stats().shared, 99);
  assert.equal(sf.stats().inFlight, 0, 'nothing is cached after the calls settle');
  await sf.run('a', slow('A2'));
  assert.equal(runs, 3, 'a later call runs again: no stale results');
  const boom = sf.run('e', async () => {
    throw new Error('boom');
  });
  const joined = sf.run('e', async () => 'never');
  await assert.rejects(boom, /boom/);
  await assert.rejects(joined, /boom/);
  assert.equal(await sf.run('e', async () => 'ok'), 'ok');
});

// ── Batcher ───────────────────────────────────────────────────────────────────────────────────────

test('Batcher groups by key, splits at maxSize, and routes per-item results and errors', async () => {
  const calls = [];
  const b = new Batcher({
    maxSize: 4,
    execute: async (key, items) => {
      calls.push([key, items.length]);
      return items.map((x) => (x < 0 ? new Error(`bad ${x}`) : `${key}:${x}`));
    },
  });
  const ps = [1, 2, 3, 4, 5, -6].map((x) => b.add('k', x)).concat([b.add('other', 7)]);
  const settled = await Promise.allSettled(ps);
  assert.deepEqual(settled.slice(0, 5).map((s) => s.value), ['k:1', 'k:2', 'k:3', 'k:4', 'k:5']);
  assert.equal(settled[5].status, 'rejected');
  assert.equal(settled[6].value, 'other:7');
  assert.deepEqual(calls.sort(), [['k', 2], ['k', 4], ['other', 1]].sort(), 'size 4 flushes at once; the rest at the end of the turn');
});

test('Batcher fails every item when execute throws or returns the wrong number of results', async () => {
  const thrower = new Batcher({ execute: async () => Promise.reject(new Error('down')) });
  const r1 = await Promise.allSettled([thrower.add('k', 1), thrower.add('k', 2)]);
  assert.ok(r1.every((s) => s.status === 'rejected'));
  const short = new Batcher({ execute: async () => ['only one'] });
  const r2 = await Promise.allSettled([short.add('k', 1), short.add('k', 2)]);
  assert.ok(r2.every((s) => s.status === 'rejected' && /2 items/.test(s.reason.message)));
});

test('Batcher with a window collects items added across turns until the window ends', async () => {
  const timers = [];
  const b = new Batcher({ windowMs: 5, setTimer: (fn) => timers.push(fn), execute: async (_, items) => items.map((x) => x * 10) });
  const p1 = b.add('k', 1);
  await Promise.resolve();
  const p2 = b.add('k', 2);
  assert.equal(timers.length, 1, 'one timer per open batch');
  timers[0]();
  assert.deepEqual(await Promise.all([p1, p2]), [10, 20]);
  assert.deepEqual(b.stats(), { batches: 1, items: 2 });
});

// ── RetryBudget ───────────────────────────────────────────────────────────────────────────────────

test('RetryBudget: retries never exceed ratio × requests + floor × seconds + initial tokens', () => {
  const r = rng();
  for (let round = 0; round < 30; round += 1) {
    const clock = manualClock();
    const ratio = r.pick([0, 0.05, 0.1, 0.5]);
    const minPerSecond = r.pick([0, 1, 10]);
    const budget = new RetryBudget({ ratio, minPerSecond, maxTokens: 1e9, now: clock.now });
    let requests = 0;
    let retries = 0;
    for (let i = 0; i < 2000; i += 1) {
      clock.advance(r.int(0, 5));
      if (r.bool(0.5)) {
        budget.onRequest();
        requests += 1;
      } else if (budget.tryRetry()) retries += 1;
      const bound = ratio * requests + minPerSecond * (clock.now() / 1000) + minPerSecond + 1e-9;
      assert.ok(retries <= bound, `retries ${retries} > bound ${bound}`);
    }
  }
});

// ── Semaphore ─────────────────────────────────────────────────────────────────────────────────────

test('Semaphore: random weighted workload never exceeds its permits and grants strictly in FIFO order', async () => {
  const r = rng();
  for (let round = 0; round < 10; round += 1) {
    const permits = r.int(1, 6);
    const sem = new Semaphore(permits);
    let inUse = 0;
    let maxInUse = 0;
    const granted = [];
    const tasks = Array.from({ length: 60 }, (_, id) => {
      const weight = r.int(1, permits);
      return sem.run(
        async () => {
          granted.push(id);
          inUse += weight;
          maxInUse = Math.max(maxInUse, inUse);
          assert.ok(inUse <= permits, `in use ${inUse} > permits ${permits}`);
          await new Promise((res) => setTimeout(res, r.int(0, 3)));
          inUse -= weight;
        },
        { weight }
      );
    });
    await Promise.all(tasks);
    assert.deepEqual(granted, sorted(granted), 'FIFO: grants follow arrival order (head-of-line)');
    assert.ok(maxInUse <= permits);
    assert.equal(sem.free, permits, 'every permit returned');
  }
});

test('Semaphore: timeout and abort free the queue, a released permit is never double-counted, setPermits works both ways', async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  await assert.rejects(sem.acquire({ timeoutMs: 5 }), /waited 5 ms/);
  const ctl = new AbortController();
  const aborted = sem.acquire({ signal: ctl.signal });
  ctl.abort(new Error('stop'));
  await assert.rejects(aborted, /stop/);
  const next = sem.acquire();
  release();
  release(); // a second call is ignored
  (await next)();
  assert.equal(sem.free, 1);
  sem.setPermits(3);
  const all = await Promise.all([sem.acquire(), sem.acquire(), sem.acquire()]);
  assert.equal(sem.free, 0);
  sem.setPermits(1); // shrink while all are held: free goes negative and recovers on release
  all.forEach((rel) => rel());
  assert.equal(sem.free, 1);
  const full = new Semaphore(1, { maxQueue: 0 });
  const held = await full.acquire();
  await assert.rejects(full.acquire(), /queue is full/);
  held();
});

// ── LeaseTable (heap) vs the previous O(E) implementation ─────────────────────────────────────────

/** The previous linear-scan implementation, kept as the oracle. */
class NaiveLeases {
  constructor({ budget, ttlMs, maxBlock, now }) {
    Object.assign(this, { budget, ttlMs, maxBlock, now, leases: new Map(), epoch: 0 });
  }
  reclaim() {
    const t = this.now();
    for (const [id, l] of this.leases) if (l.expiresAt <= t) this.leases.delete(id);
  }
  granted() {
    this.reclaim();
    let n = 0;
    for (const l of this.leases.values()) n += l.permits;
    return n;
  }
  grant(executor, want) {
    this.reclaim();
    const othersHold = this.granted() - (this.leases.get(executor)?.permits || 0);
    const permits = Math.max(0, Math.min(Math.floor(want), this.maxBlock, this.budget - othersHold));
    this.epoch += 1;
    const lease = { permits, expiresAt: this.now() + this.ttlMs, epoch: this.epoch };
    if (permits > 0) this.leases.set(executor, lease);
    else this.leases.delete(executor);
    return { granted: permits, expiresAt: lease.expiresAt, epoch: lease.epoch };
  }
  renew(executor, epoch) {
    this.reclaim();
    const l = this.leases.get(executor);
    if (!l || l.epoch !== epoch) return false;
    l.expiresAt = this.now() + this.ttlMs;
    return true;
  }
  release(executor, epoch) {
    const l = this.leases.get(executor);
    if (l && l.epoch === epoch) this.leases.delete(executor);
  }
}

test('LeaseTable (O(log E) heap) agrees with the O(E) oracle on 200 random op sequences', () => {
  const r = rng();
  for (let round = 0; round < 200; round += 1) {
    const clock = manualClock();
    const cfg = { budget: r.int(1, 40), ttlMs: r.int(1, 50), maxBlock: r.pick([Infinity, r.int(1, 10)]), now: clock.now };
    const fast = new LeaseTable(cfg);
    const slow = new NaiveLeases(cfg);
    const executors = Array.from({ length: r.int(1, 12) }, (_, i) => `e${i}`);
    const epochs = new Map();
    for (let step = 0; step < 300; step += 1) {
      clock.advance(r.int(0, 15)); // leases expire, sometimes exactly at a boundary
      const e = r.pick(executors);
      const roll = r.next();
      if (roll < 0.4) {
        const want = r.int(0, 15);
        const a = fast.grant(e, want);
        const b = slow.grant(e, want);
        assert.deepEqual(a, b, `round ${round} step ${step}: grant`);
        epochs.set(e, a.epoch);
      } else if (roll < 0.75) {
        const epoch = r.bool(0.8) ? epochs.get(e) ?? 0 : r.int(0, 50); // sometimes a stale epoch
        assert.equal(fast.renew(e, epoch), slow.renew(e, epoch), `round ${round} step ${step}: renew`);
      } else if (roll < 0.9) {
        const epoch = epochs.get(e) ?? 0;
        fast.release(e, epoch);
        slow.release(e, epoch);
      }
      const g = fast.granted();
      assert.equal(g, slow.granted(), `round ${round} step ${step}: granted`);
      assert.ok(g <= cfg.budget, 'invariant: sum(granted) <= budget');
    }
  }
});

test('LeaseTable stays fast and compact under 100,000 renewals (lazy heap compaction)', () => {
  const clock = manualClock();
  const t = new LeaseTable({ budget: 1000, ttlMs: 1000, now: clock.now });
  const epochs = Array.from({ length: 100 }, (_, i) => t.grant(`e${i}`, 10).epoch);
  const t0 = performance.now();
  for (let i = 0; i < 100_000; i += 1) {
    clock.advance(0.001);
    assert.equal(t.renew(`e${i % 100}`, epochs[i % 100]), true);
  }
  const ms = performance.now() - t0;
  assert.equal(t.granted(), 1000);
  assert.ok(ms < 2000, `100k renewals took ${ms.toFixed(0)} ms`);
});

// ── PriorityAdmission ─────────────────────────────────────────────────────────────────────────────

test('PriorityAdmission: random load never exceeds the limit and the user lane never dips into the admin reserve', async () => {
  const r = rng();
  for (let round = 0; round < 8; round += 1) {
    const limit = r.int(1, 10);
    const adm = new PriorityAdmission({ limit, ageAfterMs: 1e9 });
    const lanes = ['admin', 'user', 'batch', 'background'];
    const inFlight = { admin: 0, user: 0, batch: 0, background: 0 };
    const reserve = Math.min(2, limit - 1); // reserves never take the last slot
    const jobs = Array.from({ length: 80 }, () => {
      const lane = r.pick(lanes);
      return adm
        .run(
          lane,
          async () => {
            inFlight[lane] += 1;
            const total = Object.values(inFlight).reduce((a, b) => a + b, 0);
            assert.ok(total <= limit, `in flight ${total} > limit ${limit}`);
            if (lane !== 'admin') assert.ok(total - inFlight.admin <= limit - Math.max(0, reserve - inFlight.admin), 'lower lanes stayed out of the reserve');
            await new Promise((res) => setTimeout(res, r.int(0, 2)));
            inFlight[lane] -= 1;
          },
          { timeoutMs: 60_000 }
        )
        .catch((e) => assert.equal(e.name, 'OverloadError'));
    });
    await Promise.all(jobs);
    assert.equal(adm.inFlight, 0);
  }
});

test('PriorityAdmission: deficit round robin shares a saturated limit by weight (6 : 3 : 1)', async () => {
  const adm = new PriorityAdmission({
    limit: 1,
    ageAfterMs: 1e9,
    lanes: [
      { name: 'user', weight: 6, maxQueue: 10_000, maxWaitMs: 1e9 },
      { name: 'batch', weight: 3, maxQueue: 10_000, maxWaitMs: 1e9 },
      { name: 'background', weight: 1, maxQueue: 10_000, maxWaitMs: 1e9 },
    ],
  });
  const hold = await adm.acquire('user'); // saturate, then queue 300 per lane
  const order = [];
  const jobs = [];
  for (let i = 0; i < 300; i += 1) for (const lane of ['user', 'batch', 'background']) jobs.push(adm.run(lane, async () => void order.push(lane)));
  hold();
  await Promise.all(jobs.map((j) => j.catch(() => {})));
  const first = order.slice(0, 200);
  const share = (lane) => first.filter((l) => l === lane).length / first.length;
  assert.ok(Math.abs(share('user') - 0.6) < 0.06, `user ${share('user')}`);
  assert.ok(Math.abs(share('batch') - 0.3) < 0.06, `batch ${share('batch')}`);
  assert.ok(Math.abs(share('background') - 0.1) < 0.06, `background ${share('background')}`);
});

test('PriorityAdmission: with targetDelayMs, a standing queue makes new arrivals fail fast instead of waiting', async () => {
  const clock = manualClock();
  const adm = new PriorityAdmission({ limit: 1, targetDelayMs: 10, delayIntervalMs: 100, now: clock.now });
  // A standing queue: one request always holds the slot and the next always waits 50 ms, so no
  // request in the interval starts without waiting.
  let holder = await adm.acquire('user');
  clock.advance(101); // start a fresh interval with no samples in it yet
  for (let i = 0; i < 2; i += 1) {
    const next = adm.acquire('user');
    clock.advance(50);
    holder();
    holder = await next; // waited 50 ms > target 10 ms
  }
  assert.ok(adm.queueDelayMs > 10);
  await assert.rejects(adm.acquire('user'), (e) => e.reason === 'queue delay', 'a new arrival fails fast');
  holder();
  // The queue drains; after quiet intervals new work is admitted normally again.
  clock.advance(500);
  (await adm.acquire('user'))();
});

// ── AdaptiveLimit ─────────────────────────────────────────────────────────────────────────────────

test('AdaptiveLimit: grows additively when healthy and used, shrinks multiplicatively on overload, stays in [min, max]', () => {
  const clock = manualClock();
  const a = new AdaptiveLimit({ initial: 4, min: 2, max: 20, minSamples: 10, cooldownMs: 0, now: clock.now });
  const window = (latency, overloaded = false) => {
    for (let i = 0; i < 10; i += 1) a.observe({ latencyMs: latency, overloaded, inFlight: a.limit });
    clock.advance(1);
  };
  for (let i = 0; i < 50; i += 1) window(10);
  assert.equal(a.limit, 20, 'climbs to max');
  window(10, true);
  assert.equal(a.limit, 14, '20 × 0.7');
  for (let i = 0; i < 20; i += 1) window(10, true);
  assert.equal(a.limit, 2, 'floors at min');
  a.capAt(1);
  assert.equal(a.max, 2, 'never below min');
});

// ── ExecutorRouter: rendezvous hashing and power of two choices ───────────────────────────────────

test('Rendezvous hashing: balanced, deterministic, and only a failed executor\'s keys move', () => {
  const ids = Array.from({ length: 8 }, (_, i) => `exec-${i}`);
  let t = 0;
  const router = new ExecutorRouter({ executors: ids, breaker: { failureThreshold: 1, openMs: 1e9 }, now: () => t });
  const keys = Array.from({ length: 20_000 }, (_, i) => `key-${i}`);
  const before = keys.map((k) => router.forKey(k));
  const counts = Object.fromEntries(ids.map((id) => [id, 0]));
  for (const id of before) counts[id] += 1;
  for (const id of ids) assert.ok(Math.abs(counts[id] - 2500) < 250, `${id} got ${counts[id]} of 20000`);
  assert.deepEqual(keys.map((k) => router.forKey(k)), before, 'deterministic');
  // Open exec-3's breaker: exactly its keys move, and they spread over the others.
  return router
    .run(async () => {
      throw new Error('down');
    }, { key: keys[before.indexOf('exec-3')] })
    .catch(() => {
      const after = keys.map((k) => router.forKey(k));
      for (let i = 0; i < keys.length; i += 1) {
        if (before[i] === 'exec-3') assert.notEqual(after[i], 'exec-3');
        else assert.equal(after[i], before[i], 'a healthy executor keeps its keys');
      }
    });
});

test('Power of two choices never picks an open executor while healthy ones exist', async () => {
  const r = rng();
  const ids = Array.from({ length: 10 }, (_, i) => `e${i}`);
  // Exactly-known health: open e0..e7 by routing a failing keyed call to each until it opens.
  const fresh = new ExecutorRouter({ executors: ids, breaker: { failureThreshold: 1, openMs: 1e9 }, random: r.next, now: () => 0 });
  for (let i = 0; i < 8; i += 1) {
    const victim = `e${i}`;
    let key = 0;
    while (fresh.forKey(`k${key}`) !== victim) key += 1;
    await fresh.run(async () => Promise.reject(new Error('x')), { key: `k${key}` }).catch(() => {});
  }
  for (let i = 0; i < 2000; i += 1) assert.ok(['e8', 'e9'].includes(fresh.pick()), 'only healthy executors are picked');
});

// ── planConnections ───────────────────────────────────────────────────────────────────────────────

test('planConnections picks the largest maxPoolSize that fits, checked by brute force', () => {
  const r = rng();
  for (let i = 0; i < 2000; i += 1) {
    const input = { maxConnections: r.int(1, 5000), poolSize: r.int(1, 64), namedObjects: r.int(0, 4), replicaSetMembers: r.int(1, 7), deployOverlap: r.bool(), maxPoolSizeCap: r.pick([8, 50, 100]) };
    const plan = planConnections(input);
    const objects = (input.deployOverlap ? 2 : 1) * (input.poolSize + input.namedObjects);
    const cost = (m) => objects * (m + 2 * input.replicaSetMembers);
    let best = 0;
    for (let m = 1; m <= input.maxPoolSizeCap; m += 1) if (cost(m) <= input.maxConnections) best = m;
    if (best === 0) {
      assert.equal(plan.fits, false);
      assert.equal(plan.maxPoolSize, 1);
    } else {
      assert.equal(plan.fits, true, JSON.stringify(input));
      assert.equal(plan.maxPoolSize, best, JSON.stringify(input));
      assert.equal(plan.worstCase, cost(best));
    }
  }
});

// ── Overflow router: load parsing, queue delay, warm-ahead, retry budget ──────────────────────────

test('parseLoad and formatLoad round-trip, and parseLoad rejects malformed input', () => {
  const r = rng();
  for (let i = 0; i < 1000; i += 1) {
    const load = { active: r.int(0, 5000), limit: r.int(1, 5000) };
    if (r.bool()) load.queueMs = r.int(1, 99999) / 10;
    assert.deepEqual(parseLoad(formatLoad(load)), load);
  }
  for (const bad of ['', '3', '3/0', '-1/4', '3/4;q=', '3/4;q=x', 'a/b', '3/4 ', null, undefined, '3/4;q=1;q=2']) assert.equal(parseLoad(bad), null, String(bad));
});

test('Overflow router: queue delay marks busy, warm-ahead fires once per TTL, the retry budget caps retries', () => {
  const clock = manualClock();
  const router = createOverflowRouter({ size: 3, queueTargetMs: 25, warmRatio: 0.6, warmTtlMs: 10_000, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 }, now: clock.now });
  assert.equal(router.observeLoad(0, { active: 1, limit: 64, queueMs: 40 }, false).refused, false);
  assert.deepEqual(router.order(), [1, 2, 0], 'a long queue counts as busy even at low load');
  const first = router.observeLoad(1, { active: 50, limit: 64 }, false);
  assert.equal(first.warm, 2, 'at 78% load, wake object 2 ahead of need');
  assert.equal(router.observeLoad(1, { active: 50, limit: 64 }, false).warm, null, 'not again within the TTL');
  clock.advance(10_000);
  assert.equal(router.observeLoad(1, { active: 50, limit: 64 }, false).warm, 2);
  assert.equal(router.observeLoad(2, { active: 64, limit: 64 }, true).warm, null, 'the last object has no next');
  // ratio 0 and floor 0: no retries at all once the initial token is spent.
  const tight = createOverflowRouter({ size: 2, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 }, now: clock.now });
  for (let i = 0; i < 5; i += 1) tight.onRequest();
  assert.equal(tight.allowRetry(), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoolHost, createConnection, LOAD_HEADER, BUSY_HEADER, WAIT_HEADER, resetObjectLocation } from '../dist/index.js';
import { tick } from './helpers.js';

// objectLocation() would call Cloudflare's trace endpoint; tests run with timing off or a stubbed fetch.
const fakeClient = () => {
  const state = { opens: 0, closes: 0 };
  return {
    state,
    open: async () => {
      state.opens += 1;
      return { id: state.opens };
    },
    close: async () => {
      state.closes += 1;
    },
  };
};

test('serve: opens the client once, passes it to the handler, reports load', async () => {
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close, maxInFlight: 4, timing: false });
  const seen = [];
  const handler = async (client) => {
    seen.push(client.id);
    return new Response('ok');
  };
  const [a, b] = await Promise.all([host.serve(new Request('https://x/1'), handler), host.serve(new Request('https://x/2'), handler)]);
  assert.deepEqual(seen, [1, 1], 'one client shared by concurrent requests');
  assert.equal(db.state.opens, 1);
  assert.match(a.headers.get(LOAD_HEADER), /^[12]\/4$/);
  assert.equal(b.status, 200);
  await host.close();
});

test('serve: at maxInFlight the next request is refused before it runs', async () => {
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close, maxInFlight: 1, timing: false, busyBody: ({ active, limit }) => ({ busy: `${active}/${limit}` }) });
  let release;
  const slow = host.serve(new Request('https://x/slow'), () => new Promise((resolve) => (release = () => resolve(new Response('slow')))));
  await tick();
  let ran = false;
  const refused = await host.serve(new Request('https://x/fast', { headers: { 'x-request-id': 'r1' } }), async () => {
    ran = true;
    return new Response('fast');
  });
  assert.equal(ran, false);
  assert.equal(refused.status, 503);
  assert.equal(refused.headers.get(BUSY_HEADER), '1');
  assert.equal(refused.headers.get('x-request-id'), 'r1');
  assert.deepEqual(await refused.json(), { busy: '1/1' });
  release();
  assert.equal((await slow).status, 200);
  await host.close();
});

test('serve with admit: false queues instead of refusing (objects outside the pool)', async () => {
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close, maxInFlight: 1, timing: false });
  let release;
  const slow = host.serve(new Request('https://x/a'), () => new Promise((resolve) => (release = () => resolve(new Response('a')))), { admit: false });
  await tick();
  const second = await host.serve(new Request('https://x/b'), async () => new Response('b'), { admit: false });
  assert.equal(second.status, 200);
  assert.equal(second.headers.get(LOAD_HEADER), null, 'no load header outside the pool');
  release();
  await slow;
  await host.close();
});

test('the idle close shuts the connection; the next request reopens it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const db = fakeClient();
  const events = [];
  const host = createPoolHost({ open: db.open, close: db.close, idleMs: 1000, timing: false, onEvent: (e) => events.push(e.type) });
  await host.serve(new Request('https://x/1'), async () => new Response('1'));
  t.mock.timers.tick(1300); // idleMs plus the largest jitter
  await tick();
  assert.equal(db.state.closes, 1);
  assert.deepEqual(events, ['closed']);
  await host.serve(new Request('https://x/2'), async (client) => new Response(String(client.id)));
  assert.equal(db.state.opens, 2);
  await host.close();
});

test('run(): counted work with the client (alarms, RPC)', async () => {
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close, timing: false });
  assert.equal(await host.run(async (client) => client.id * 10), 10);
  assert.equal(host.stats().active, 0);
  await host.close();
});

test('timing: adds object;dur with the learned location', async (t) => {
  resetObjectLocation();
  t.after(resetObjectLocation);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('fl=1\ncolo=SIN\n');
  t.after(() => (globalThis.fetch = realFetch));
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close });
  await host.serve(new Request('https://x/1'), async () => new Response('1')); // starts learning
  await tick();
  const out = await host.serve(new Request('https://x/2'), async () => new Response('2', { headers: { 'server-timing': 'db;dur=3' } }));
  assert.match(out.headers.get('server-timing'), /^db;dur=3, object;dur=[\d.]+;desc="SIN"$/);
  await host.close();
});

test('createConnection: single-flight open, a failed open is retried, close is safe any time', async () => {
  let opens = 0;
  let fail = true;
  const closed = [];
  const connection = createConnection({
    open: async () => {
      opens += 1;
      if (fail) throw new Error('down');
      return { n: opens };
    },
    close: (client) => closed.push(client.n),
  });
  await connection.close(); // nothing open
  await assert.rejects(connection.get(), /down/);
  assert.equal(connection.isOpen, false, 'a failure is not cached');
  fail = false;
  const [a, b] = await Promise.all([connection.get(), connection.get()]);
  assert.equal(a, b);
  assert.equal(opens, 2);
  await connection.close();
  assert.deepEqual(closed, [2]);
  assert.deepEqual(connection.stats(), { open: false, opens: 1, closes: 1 });
  assert.throws(() => createConnection({ open: 1, close: 2 }), TypeError);
});

// Regression: checking "is there room?" and reserving the slot must be one synchronous step. When
// the check came before an await, N simultaneous requests all passed it and overran the limit.
test('tryRun admits exactly maxInFlight of many simultaneous callers, never more', async () => {
  const host = createPoolHost({ open: async () => ({}), close: async () => {}, maxInFlight: 3, timing: false });
  let running = 0;
  let peak = 0;
  const attempts = Array.from({ length: 20 }, () =>
    host.tryRun(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, 10));
      running -= 1;
      return 'ran';
    })
  );
  const admitted = attempts.filter(Boolean);
  assert.equal(admitted.length, 3);
  assert.deepEqual(await Promise.all(admitted), ['ran', 'ran', 'ran']);
  assert.equal(peak, 3);
  assert.equal(host.active, 0);
  assert.notEqual(host.tryRun(async () => 'again'), null, 'room again once they finish');
});

// ── waiting when full (HTTP path) ───────────────────────────────────────────────────────────────

import { routeWithOverflow as route2, createOverflowRouter as router2, WAIT_HEADER as WAIT } from '../dist/index.js';

const gate = () => {
  let open;
  const p = new Promise((r) => (open = r));
  return { p, open };
};

test('a full host queues a request marked to wait, FIFO, and runs it when a slot frees', async () => {
  const host = createPoolHost({ open: async () => ({}), close: async () => {}, maxInFlight: 1, timing: false });
  const g = gate();
  const order = [];
  const first = host.serve(new Request('https://x/1'), async () => (await g.p, order.push(1), new Response('1')));
  await new Promise((r) => setTimeout(r, 5));
  const refused = await host.serve(new Request('https://x/2'), async () => new Response('2'));
  assert.equal(refused.status, 503, 'not marked: refused at once');
  const waitReq = (n) => new Request(`https://x/${n}`, { headers: { [WAIT]: '2000' } });
  const second = host.serve(waitReq(3), async () => (order.push(3), new Response('3')));
  const third = host.serve(waitReq(4), async () => (order.push(4), new Response('4')));
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, [], 'they wait while the slot is taken');
  g.open();
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.deepEqual([a.status, b.status, c.status], [200, 200, 200]);
  assert.deepEqual(order, [1, 3, 4], 'first in, first out');
  assert.equal(host.active, 0);
});

test('the wait queue is bounded and every wait has a deadline', async () => {
  const host = createPoolHost({ open: async () => ({}), close: async () => {}, maxInFlight: 1, waitQueue: 2, maxWaitMs: 60, timing: false });
  const g = gate();
  const busy = host.serve(new Request('https://x/0'), async () => (await g.p, new Response('0')));
  await new Promise((r) => setTimeout(r, 5));
  const marked = () => new Request('https://x/w', { headers: { [WAIT]: '10000' } });
  const waiting = [host.serve(marked(), async () => new Response('a')), host.serve(marked(), async () => new Response('b'))];
  const overflow = await host.serve(marked(), async () => new Response('c'));
  assert.equal(overflow.status, 503, 'queue of 2 × 1 full: refused');
  const timedOut = await Promise.all(waiting);
  assert.deepEqual(timedOut.map((r) => r.status), [503, 503], 'maxWaitMs (60) caps the 10 s the Worker asked for');
  g.open();
  assert.equal((await busy).status, 200);
});

test('router: every object full → one last attempt marked to wait, which the object queues', async () => {
  const router = router2({ size: 2 });
  const seen = [];
  const stub = (i) => ({
    async fetch(req) {
      seen.push([i, req.headers.get(WAIT)]);
      return req.headers.get(WAIT) ? new Response('queued then served') : new Response('busy', { status: 503, headers: { 'x-edge-pool-busy': '1', 'x-edge-pool-load': '64/64' } });
    },
  });
  const out = await route2(new Request('https://api.test/x', { method: 'POST', body: '{"a":1}', headers: { 'content-length': '7' } }), { router, stub, maxAttempts: 2 });
  assert.equal(out.status, 200);
  assert.equal(await out.text(), 'queued then served');
  assert.deepEqual(seen.map(([, w]) => w), [null, '10000'], 'the final attempt can wait');
  assert.match(out.headers.get('server-timing'), /wait/);
});

test('router: a large or unknown-length body is streamed once, marked to wait, never buffered', async () => {
  const router = router2({ size: 3 });
  const seen = [];
  const stub = (i) => ({
    async fetch(req) {
      seen.push(i);
      return new Response(`${req.headers.get(WAIT)}:${(await req.text()).length}`);
    },
  });
  const big = 'x'.repeat(2 * 1024 * 1024);
  const out = await route2(new Request('https://api.test/upload', { method: 'POST', body: big, headers: { 'content-length': String(big.length) } }), { router, stub, maxAttempts: 3 });
  assert.equal(await out.text(), `10000:${big.length}`);
  assert.deepEqual(seen, [0], 'one object, one attempt');
});

test('timing: queue;dur only when the request really waited for a slot', async (t) => {
  resetObjectLocation();
  t.after(resetObjectLocation);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('fl=1\ncolo=SIN\n');
  t.after(() => (globalThis.fetch = realFetch));
  const db = fakeClient();
  const host = createPoolHost({ open: db.open, close: db.close, maxInFlight: 1 });
  const plain = await host.serve(new Request('https://x/1'), async () => new Response('1'));
  assert.doesNotMatch(plain.headers.get('server-timing'), /queue/, 'no wait, no queue entry');
  const release = host.hold();
  const queued = host.serve(new Request('https://x/2', { headers: { [WAIT_HEADER]: '1000' } }), async () => new Response('2'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  release();
  assert.match((await queued).headers.get('server-timing'), /queue;dur=[\d.]+/);
  await host.close();
});

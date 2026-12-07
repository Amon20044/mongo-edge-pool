import test from 'node:test';
import assert from 'node:assert/strict';
import { createPoolHost, createConnection, LOAD_HEADER, BUSY_HEADER, resetObjectLocation } from '../dist/index.js';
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

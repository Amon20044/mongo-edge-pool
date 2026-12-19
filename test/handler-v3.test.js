import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPoolHost, createOverflowRouter, planConnections, routeWithOverflow, busyResponse, WAIT_HEADER, BUSY_HEADER, parseLoad } from '../dist/index.js';

const url = 'https://example.org/';
const refused = () => busyResponse({ active: 1, limit: 1 });

test('a full pool waits once, and exhausting retry credit never buys an extra waiting attempt', async () => {
  const router = createOverflowRouter({ size: 2, retryBudget: { ratio: 0, minPerSecond: 0 } });
  const waits = [];
  const stub = () => ({ fetch: async r => { waits.push(r.headers.get(WAIT_HEADER)); return refused(); } });
  await routeWithOverflow(new Request(url, { headers: { [WAIT_HEADER]: '500' } }), { router, stub });
  assert.deepEqual(waits, [null]);
  router.observeLoad(1, null, true);
  await routeWithOverflow(new Request(url), { router, stub, waitMs: 50 });
  assert.deepEqual(waits, [null, '50']);
});

test('a handler cannot cause replay after execution, even if it echoes a busy marker', async () => {
  let calls = 0;
  const host = createPoolHost({ open: async () => true, close() {}, timing: false });
  const stub = () => ({ fetch: r => host.serve(r, async () => { calls++; return refused(); }) });
  const response = await routeWithOverflow(new Request(url, { method: 'POST' }), { router: createOverflowRouter({ size: 4 }), stub });
  assert.equal(response.status, 503);
  assert.equal(response.headers.has(BUSY_HEADER), false);
  assert.equal(calls, 1);
  await host.close();
});

test('a reset never replays a write, even when the body could be replayed', async () => {
  let calls = 0;
  const stub = () => ({ fetch: async r => {
    calls++;
    assert.equal(await r.text(), 'data');
    throw new Error('reset');
  } });
  await assert.rejects(routeWithOverflow(new Request(url, { method: 'POST', body: 'data' }), { router: createOverflowRouter({ size: 3 }), stub }), /reset/);
  assert.equal(calls, 1);
});

test('a string body without content-length is measured: replayable on a refusal and queueable (#17)', async () => {
  const seen = [];
  const stub = (index) => ({ fetch: async r => {
    seen.push({ index, body: await r.text(), length: r.headers.get('content-length'), wait: r.headers.get(WAIT_HEADER) });
    return seen.length === 1 ? refused() : new Response('ok');
  } });
  const request = new Request(url, { method: 'POST', body: 'héllo' });
  assert.equal(request.headers.get('content-length'), null, 'the runtime declares no length');
  const response = await routeWithOverflow(request, { router: createOverflowRouter({ size: 3 }), stub });
  assert.equal(await response.text(), 'ok');
  assert.equal(seen.length, 2, 'the refused attempt moved on to a second object');
  assert.notEqual(seen[0].index, seen[1].index);
  for (const attempt of seen) {
    assert.equal(attempt.body, 'héllo');
    assert.equal(attempt.length, '6', 'the byte length is declared, so the object may queue it');
  }
  assert.equal(seen[0].wait, null);
  assert.equal(seen[1].wait, '10000', 'the last attempt may wait');
});

test('a body larger than maxBufferBytes with no length streams once, whole, marked to wait', async () => {
  let calls = 0;
  const chunks = ['abc', 'def', 'ghi'];
  const body = new ReadableStream({ pull(controller) { const next = chunks.shift(); if (next) controller.enqueue(new TextEncoder().encode(next)); else controller.close(); } });
  const stub = () => ({ fetch: async r => {
    calls++;
    assert.equal(r.headers.get(WAIT_HEADER), '10000');
    assert.equal(r.headers.get('content-length'), null);
    assert.equal(await r.text(), 'abcdefghi', 'the bytes read to measure it are not lost');
    return new Response('ok');
  } });
  const response = await routeWithOverflow(new Request(url, { method: 'POST', body, duplex: 'half' }), { router: createOverflowRouter({ size: 3 }), stub, maxBufferBytes: 4 });
  assert.equal(response.status, 200);
  assert.equal(calls, 1);
});

test('queue releases declared bytes on abort and refuses overflow or unknown sizes', async () => {
  const host = createPoolHost({ open: async () => true, close() {}, timing: false, maxInFlight: 1, maxQueueBytes: 4 });
  const release = host.hold();
  const controller = new AbortController();
  const submit = (length, signal) => host.serve(new Request(url, { method: 'POST', body: 'data', signal,
    headers: { [WAIT_HEADER]: '1000', ...(length && { 'content-length': length }) } }), async () => new Response('done'));
  const queued = submit('4', controller.signal);
  assert.equal((await submit('4')).status, 503);
  assert.equal((await submit()).status, 503);
  assert.equal(host.stats().queuedBytes, 4);
  controller.abort();
  assert.equal((await queued).status, 503);
  assert.equal(host.stats().waiting, 0);
  assert.equal(host.stats().queuedBytes, 0);
  const accepted = submit('4');
  await new Promise(resolve => setImmediate(resolve));
  release();
  assert.equal((await accepted).status, 200);
  assert.equal(host.stats().queuedBytes, 0);
  await host.close();
});

test('low concurrency cannot hide a hot object and hints expire', () => {
  let now = 0;
  const router = createOverflowRouter({ size: 2, objectMaxRps: 800, now: () => now });
  router.observeLoad(0, parseLoad('1/32;r=800'), false);
  assert.equal(router.order()[0], 1);
  now = 6000;
  assert.equal(router.order()[0], 0);
});

test('single member static plan reserves recovery and rolling deployment capacity', () => {
  const config = { poolSize: 8, namedObjects: 3, replicaSetMembers: 1, maxConnections: 500, reserveConnections: 60 };
  const plan = planConnections(config);
  assert.equal(plan.maxPoolSize, 18);
  assert.equal(plan.worstCase, 500);
  assert.equal(planConnections({ ...config, reserveConnections: 470 }).fits, false);
});

test('the handler prefix expands on pressure, rotates at full load and collapses after idle', () => {
  let now = 0;
  const r = createOverflowRouter({ size: 3, objectMaxRps: 800, now: () => now });
  assert.deepEqual(r.pickPair(), [0, 1]);
  r.observeLoad(0, parseLoad('1/32;r=801'), false);
  assert.deepEqual(r.pickPair(), [1, 2]);
  r.observeLoad(1, null, true);
  assert.deepEqual(r.pickPair(), [2]);
  r.observeLoad(2, null, true);
  assert.equal(r.pickPair().length, 1);
  assert.notEqual(r.pickPair()[0], r.pickPair()[0]);
  now += 6000;
  assert.deepEqual(r.pickPair(), [0, 1]);
});

test('cancellation while opening the client does not run a handler or leak its slot', async () => {
  const controller = new AbortController();
  const host = createPoolHost({ open: async () => { controller.abort(); return true; }, close() {} });
  await assert.rejects(host.serve(new Request(url, { signal: controller.signal }), () => assert.fail()), { name: 'AbortError' });
  assert.equal(host.stats().active, 0);
  await host.close();
});

test('invalid limits fail closed and named responses cannot leak private queue headers', async () => {
  const opts = { open: async () => true, close() {} };
  for (const bad of [{ waitQueue: NaN }, { waitQueue: -1 }, { maxWaitMs: Infinity }]) {
    assert.throws(() => createPoolHost({ ...opts, ...bad }), RangeError);
  }
  const host = createPoolHost(opts);
  const reply = await host.serve(new Request(url), async () => new Response('ok', { headers: { [WAIT_HEADER]: '99' } }), { admit: false });
  assert.equal(reply.headers.has(WAIT_HEADER), false);
  await host.close();
});

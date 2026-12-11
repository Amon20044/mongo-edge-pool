import test from 'node:test';
import assert from 'node:assert/strict';
import { createOverflowRouter, routeWithOverflow, busyResponse, withLoad, stripPoolHeaders, parseLoad, LOAD_HEADER, BUSY_HEADER } from '../dist/index.js';

const res = (headers) => new Response('{}', { headers });

test('parseLoad reads "active/limit" and rejects anything else', () => {
  assert.deepEqual(parseLoad('3/64'), { active: 3, limit: 64 });
  for (const bad of [null, undefined, '', '3', '3/0', '-1/4', 'a/b', '3/64/1']) assert.equal(parseLoad(bad), null, String(bad));
});

test('quiet traffic stays on object 0; a busy object overflows to the next until its hint expires', () => {
  let now = 0;
  const router = createOverflowRouter({ size: 3, busyRatio: 0.85, hintTtlMs: 2000, now: () => now });
  assert.deepEqual(router.order(), [0, 1, 2]);
  assert.equal(router.observe(0, res({ [LOAD_HEADER]: '10/64' })), false);
  assert.deepEqual(router.order(), [0, 1, 2], 'light load: object 0 keeps everything');
  router.observe(0, res({ [LOAD_HEADER]: '55/64' })); // 86%
  assert.deepEqual(router.order(), [1, 2, 0], 'object 0 near its limit: new requests go to object 1');
  assert.equal(router.observe(1, res({ [BUSY_HEADER]: '1' })), false, 'a success can never be a refusal');
  assert.equal(router.observe(1, busyResponse({ active: 64, limit: 64 })), true, 'a refusal means try another object');
  assert.deepEqual(router.order(), [2, 0, 1], 'free objects first, then busy ones by soonest expiry');
  now = 2500;
  assert.deepEqual(router.order(), [0, 1, 2], 'hints expire: back to the lowest object');
});

test('a response under the ratio clears an earlier busy hint', () => {
  const router = createOverflowRouter({ size: 2, now: () => 0 });
  router.observe(0, res({ [LOAD_HEADER]: '64/64' }));
  assert.deepEqual(router.order(), [1, 0]);
  router.observe(0, res({ [LOAD_HEADER]: '1/64' }));
  assert.deepEqual(router.order(), [0, 1]);
});

test('createOverflowRouter rejects a size that is not a positive integer', () => {
  for (const size of [0, -1, 1.5, NaN, undefined]) assert.throws(() => createOverflowRouter({ size }), RangeError);
});

test('a refused write is sent again, body intact, to the next object; internal headers never leave', async () => {
  const router = createOverflowRouter({ size: 2 });
  const seen = [];
  const stub = (index) => ({
    async fetch(request) {
      seen.push([index, request.method, await request.text()]);
      if (index === 0) return busyResponse({ active: 64, limit: 64, requestId: 'rid-1' });
      return new Response('{"ok":true}', { status: 201, headers: { [LOAD_HEADER]: '1/64', 'x-request-id': 'rid-1' } });
    },
  });
  const out = await routeWithOverflow(new Request('https://api.test/teams', { method: 'POST', headers: { 'content-length': '12' }, body: '{"name":"a"}' }), { router, stub, maxAttempts: 2 });
  assert.deepEqual(seen, [
    [0, 'POST', '{"name":"a"}'],
    [1, 'POST', '{"name":"a"}'],
  ]);
  assert.equal(out.status, 201);
  assert.equal(out.headers.get(LOAD_HEADER), null);
  assert.equal(out.headers.get(BUSY_HEADER), null);
  assert.equal(out.headers.get('x-request-id'), 'rid-1');
  assert.match(out.headers.get('server-timing'), /edge;dur=[\d.]+;desc="pool-1", overflow;desc="2"/);
});

test('every object busy: the last refusal (503, Retry-After) reaches the caller, after at most maxAttempts', async () => {
  const router = createOverflowRouter({ size: 3 });
  let calls = 0;
  const stub = () => ({
    async fetch() {
      calls += 1;
      return busyResponse({ active: 64, limit: 64 });
    },
  });
  const out = await routeWithOverflow(new Request('https://api.test/items'), { router, stub, maxAttempts: 2, waitWhenFull: false });
  assert.equal(calls, 2);
  assert.equal(out.status, 503);
  assert.equal(out.headers.get('retry-after'), '1');
  assert.equal(out.headers.get(BUSY_HEADER), null);
  assert.deepEqual(await out.json(), { error: { code: 'POOL_BUSY', message: 'Temporarily at capacity. Retry in a moment.' } });
});

test('busyResponse takes your own error body', async () => {
  const out = busyResponse({ active: 2, limit: 2, body: { ok: false, reason: 'busy' } });
  assert.equal(out.status, 503);
  assert.equal(out.headers.get(LOAD_HEADER), '2/2');
  assert.deepEqual(await out.json(), { ok: false, reason: 'busy' });
});

test('withLoad and stripPoolHeaders keep status, body and other headers', async () => {
  const original = new Response('hello', { status: 202, statusText: 'Accepted', headers: { 'x-keep': '1' } });
  const loaded = withLoad(original, 3, 8);
  assert.equal(loaded.headers.get(LOAD_HEADER), '3/8');
  const stripped = stripPoolHeaders(loaded);
  assert.equal(stripped.status, 202);
  assert.equal(stripped.statusText, 'Accepted');
  assert.equal(stripped.headers.get('x-keep'), '1');
  assert.equal(stripped.headers.get(LOAD_HEADER), null);
  assert.equal(await stripped.text(), 'hello');
  const plain = new Response('x');
  assert.equal(stripPoolHeaders(plain), plain, 'no copy when there is nothing to strip');
});

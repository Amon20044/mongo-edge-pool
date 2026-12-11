// mongoEdgeHttp: wire format and error mapping against a fake server (no network). The live server is
// covered by bench/server-check-client.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BSON } from 'mongodb';
import { mongoEdgeHttp, MongoEdgeAmbiguousWriteError } from '../dist/http/index.js';
import { MongoEdgeBusyError, MongoEdgeTimeoutError } from '../dist/db/index.js';

const reply = (status, body) => new Response(BSON.serialize(body), { status, headers: { 'content-type': 'application/bson' } });
const client = (fetch, extra = {}) => mongoEdgeHttp({ url: 'https://mep.test/', token: 'tok', bson: BSON, timeoutMs: 200, fetch, ...extra });

test('sends one BSON call with auth, budget and queueMs; returns data', async () => {
  let seen;
  const fetch = async (url, init) => { seen = { url, init, body: BSON.deserialize(new Uint8Array(init.body)) }; return reply(200, { ok: true, data: { _id: 7, n: 1 } }); };
  const doc = await client(fetch, { queueMs: 150 }).db('app').collection('users').findOne({ _id: 7 }, { projection: { n: 1 } });
  assert.deepEqual(doc, { _id: 7, n: 1 });
  assert.equal(seen.url, 'https://mep.test/v1/execute');
  assert.equal(seen.init.headers.authorization, 'Bearer tok');
  assert.equal(seen.init.headers['content-type'], 'application/bson');
  assert.deepEqual({ ...seen.body, calls: undefined }, { v: 1, db: 'app', budgetMs: 200, queueMs: 150, calls: undefined });
  assert.deepEqual(seen.body.calls, [{ coll: 'users', op: 'findOne', args: [{ _id: 7 }, { projection: { n: 1 } }] }]);
});

test('503 is MongoEdgeBusyError with retryAfterMs: nothing ran', async () => {
  const fetch = async () => reply(503, { ok: false, busy: true, reason: 'wait timeout', retryAfterMs: 300 });
  const err = await client(fetch).db('a').collection('b').insertOne({ x: 1 }).catch((e) => e);
  assert.ok(err instanceof MongoEdgeBusyError);
  assert.equal(err.retryAfterMs, 300);
});

test('a server error keeps name, code and labels', async () => {
  const fetch = async () => reply(200, { ok: false, busy: false, error: { name: 'MongoServerError', message: 'E11000 duplicate key', code: 11000, errorLabels: [] } });
  const err = await client(fetch).db('a').collection('b').insertOne({ _id: 1 }).catch((e) => e);
  assert.equal(err.name, 'MongoServerError');
  assert.equal(err.code, 11000);
});

test('401/403 carry the server error name', async () => {
  const fetch = async () => reply(403, { ok: false, busy: false, error: { name: 'MongoEdgeForbidden', message: 'database not allowed' } });
  const err = await client(fetch).db('admin').collection('x').findOne({}).catch((e) => e);
  assert.equal(err.name, 'MongoEdgeForbidden');
});

test('a write that times out is ambiguous, a read that times out is a timeout; never retried', async () => {
  let calls = 0;
  // A real hanging request holds an open socket; this fake holds a timer instead, so the process
  // stays alive until the client's timeout (AbortSignal.timeout uses an unref'd timer) aborts it.
  const hang = (url, init) => {
    calls += 1;
    const socket = setInterval(() => {}, 1000);
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => { clearInterval(socket); reject(init.signal.reason); }));
  };
  const c = client(hang);
  const w = await c.db('a').collection('b').updateOne({ _id: 1 }, { $inc: { n: 1 } }).catch((e) => e);
  assert.ok(w instanceof MongoEdgeAmbiguousWriteError, w?.name);
  assert.equal(w.ambiguous, true);
  const r = await c.db('a').collection('b').findOne({ _id: 1 }).catch((e) => e);
  assert.ok(r instanceof MongoEdgeTimeoutError, r?.name);
  assert.equal(calls, 2, 'one request per call: no automatic retry');
  assert.deepEqual(c.stats(), { calls: 2, ok: 0, busy: 0, errors: 1, ambiguous: 1 });
});

test('a non-BSON body is a protocol error', async () => {
  const fetch = async () => new Response('<html>bad gateway</html>', { status: 502 });
  const err = await client(fetch).db('a').collection('b').findOne({}).catch((e) => e);
  assert.equal(err.name, 'MongoEdgeProtocolError');
});

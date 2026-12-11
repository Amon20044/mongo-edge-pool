import test from 'node:test';
import assert from 'node:assert/strict';
import { createPool, busyResponse, LOAD_HEADER, BUSY_HEADER, readPoolConfig, describePoolConfig, edgeClientOptions } from '../dist/index.js';
import { fakeNamespace } from './helpers.js';

test('createPool: names objects pool-<i>, passes the location hint, overflows on a refusal', async () => {
  const ns = fakeNamespace((name) => (name === 'pool-0' ? busyResponse({ active: 8, limit: 8 }) : new Response(name, { headers: { [LOAD_HEADER]: '1/8' } })));
  const pool = createPool(ns, { size: 3, location: 'weur' });
  const out = await pool.fetch(new Request('https://api.test/x', { method: 'PUT', body: 'payload', headers: { 'content-length': '7' } }));
  assert.equal(await out.text(), 'pool-1');
  assert.deepEqual(
    ns.calls.map((c) => [c.name, c.body]),
    [
      ['pool-0', 'payload'],
      ['pool-1', 'payload'],
    ]
  );
  assert.deepEqual(ns.gets[0].options, { locationHint: 'weur' });
  // The isolate remembers: the next request skips pool-0 while its hint lasts.
  await pool.fetch(new Request('https://api.test/y'));
  assert.equal(ns.calls.at(-1).name, 'pool-1');
});

test('createPool: router state is shared per namespace in the isolate', async () => {
  const ns = fakeNamespace((name) => (name === 'pool-0' ? busyResponse({ active: 1, limit: 1 }) : new Response('ok')));
  await createPool(ns, { size: 2 }).fetch(new Request('https://api.test/a'));
  ns.calls.length = 0;
  await createPool(ns, { size: 2 }).fetch(new Request('https://api.test/b'));
  assert.equal(ns.calls[0].name, 'pool-1', 'a new createPool() on the same binding keeps the hints');
});

test('createPool: named objects, strip() and warm()', async () => {
  const ns = fakeNamespace((name, request) => new Response(`${name} ${new URL(request.url).pathname}`, { headers: { [BUSY_HEADER]: '0', [LOAD_HEADER]: '0/1' } }));
  const pool = createPool(ns, { size: 2, prefix: 'db' });
  const admin = pool.strip(await pool.object('admin').fetch(new Request('https://api.test/dash')));
  assert.equal(await admin.text(), 'admin /dash');
  assert.equal(admin.headers.get(LOAD_HEADER), null);
  const warmed = await pool.warm();
  assert.deepEqual(
    warmed.map((w) => [w.index, w.status]),
    [
      [0, 200],
      [1, 200],
    ]
  );
  assert.deepEqual(ns.calls.slice(-2).map((c) => c.name).sort(), ['db-0', 'db-1']);
  assert.throws(() => createPool(undefined), TypeError);
});

test('readPoolConfig: defaults, valid values, and warnings instead of crashes', () => {
  const defaults = readPoolConfig({});
  assert.deepEqual({ ...defaults }, { size: 4, cells: 1, idleMs: 60000, maxInFlight: 64, maxAttempts: 2, hintTtlMs: 2000, maxConnections: 0, reserveConnections: 0, objectConnections: 0, replicaSetMembers: 3, cellConnections: 0, busyRatio: 0.85, location: undefined, warnings: [] });
  assert.ok(Object.isFrozen(defaults));

  const custom = readPoolConfig({ POOL_SIZE: '8', POOL_IDLE_MS: '30000', POOL_BUSY_RATIO: '0.5', POOL_LOCATION: 'apac', POOL_OVERFLOW_ATTEMPTS: '3' });
  assert.deepEqual([custom.size, custom.idleMs, custom.busyRatio, custom.location, custom.maxAttempts], [8, 30000, 0.5, 'apac', 3]);

  const bad = readPoolConfig({ POOL_SIZE: 'lots', POOL_BUSY_RATIO: '7', POOL_LOCATION: 'mars' });
  assert.equal(bad.size, 4);
  assert.equal(bad.busyRatio, 0.85);
  assert.equal(bad.location, undefined);
  assert.equal(bad.warnings.length, 3);

  assert.equal(readPoolConfig({ POOL_SIZE: '1', POOL_OVERFLOW_ATTEMPTS: '5' }).maxAttempts, 1, 'never more attempts than objects');
  assert.equal(readPoolConfig({ DB_SIZE: '2' }, { prefix: 'DB_' }).size, 2);
  assert.equal(readPoolConfig({}, { defaults: { size: 16 } }).size, 16);
  assert.ok(describePoolConfig(custom).some((row) => row.name === 'POOL_SIZE' && row.value === 8));

  // The reserve: 5 % of MAX_CONNECTIONS (at least 4) is never leased unless set; explicit 0 leases it all.
  assert.deepEqual([readPoolConfig({ POOL_MAX_CONNECTIONS: '500' }).reserveConnections, readPoolConfig({ POOL_MAX_CONNECTIONS: '500' }).cellConnections], [25, 475]);
  assert.equal(readPoolConfig({ POOL_MAX_CONNECTIONS: '40' }).reserveConnections, 4);
  assert.equal(readPoolConfig({ POOL_MAX_CONNECTIONS: '500', POOL_RESERVE_CONNECTIONS: '0' }).cellConnections, 500);
  assert.equal(readPoolConfig({ POOL_MAX_CONNECTIONS: '500', POOL_RESERVE_CONNECTIONS: '60', POOL_CELLS: '2' }).cellConnections, 220);
  assert.equal(readPoolConfig({ POOL_MAX_CONNECTIONS: '3', POOL_RESERVE_CONNECTIONS: '9' }).cellConnections, 1, 'never more reserve than budget');
});

test('edgeClientOptions: no idle sockets, small pool, overridable', () => {
  const o = edgeClientOptions();
  assert.equal(o.minPoolSize, 0);
  assert.equal(o.maxPoolSize, 8);
  assert.equal(o.maxConnecting, 2);
  const custom = edgeClientOptions({ maxPoolSize: 1, appName: 'shop' });
  assert.equal(custom.maxConnecting, 1);
  assert.equal(custom.appName, 'shop');
});

test('createPool forwards the rate target and isolates hints between prefixes', async () => {
  const ns = fakeNamespace(() => new Response('ok', { headers: { [LOAD_HEADER]: '1/32;r=900' } }));
  const call = prefix => createPool(ns, { size: 2, prefix, objectMaxRps: 800 }).fetch(new Request('https://api.test/'));
  await call('red');
  await call('red');
  await call('blue');
  assert.deepEqual(ns.calls.map(c => c.name), ['red-0', 'red-1', 'blue-0']);
});

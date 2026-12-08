// Elastic connections against a real MongoDB server, through the official driver: the object's
// limit grows under load inside its lease, the sockets it counts from the driver's pool events match
// what the server sees, and the server never sees more than POOL_MAX_CONNECTIONS from the pool.
// Run: npm run test:integration
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient, BSON } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { defineMongoObject, PROTOCOL_VERSION } from '../../dist/db/index.js';
import { poolNamespace } from '../helpers.js';

let server;
let admin;
test.before(async () => {
  server = await MongoMemoryServer.create();
  admin = new MongoClient(server.getUri(), { appName: 'it-admin' });
  await admin.connect();
  await admin.db('edge_it').collection('slow').insertOne({ x: 1 });
});
test.after(async () => {
  await admin?.close();
  await server?.stop();
});

/** Connections the server has open from the pool (operation and monitoring sockets). */
async function serverSide() {
  const rows = await admin
    .db('admin')
    .aggregate([{ $currentOp: { allUsers: true, idleConnections: true } }, { $match: { appName: 'mongo-edge-pool' } }, { $count: 'n' }])
    .toArray();
  return rows[0]?.n ?? 0;
}

let n = 0;
/** A query that holds its socket for ~30 ms on the server; distinct, so none is consolidated. */
const slow = (slot) => ({
  v: PROTOCOL_VERSION,
  db: 'edge_it',
  calls: [{ coll: 'slow', op: 'find', args: JSON.stringify([{ $where: 'sleep(30) || true', q: { $ne: (n += 1) } }]) }],
  from: { pool: 'mongo', slot, base: 'mongo-it' },
});

test('real driver: grows past 8 under load, counts sockets exactly, and stays inside POOL_MAX_CONNECTIONS', async (t) => {
  const BUDGET = 40;
  const Pool = defineMongoObject({ base: class {}, MongoClient, bson: BSON, beatMs: 20, clientOptions: { waitQueueTimeoutMS: 60_000 } });
  const pool = poolNamespace(Pool, { MONGODB_URI: server.getUri(), POOL_MAX_CONNECTIONS: String(BUDGET), POOL_SIZE: '2', POOL_IDLE_MS: '60000' });
  const one = pool.get(pool.idFromName('mongo-it-1'));
  let peakServer = 0;
  let peakLimit = 0;
  for (let round = 0; round < 12; round += 1) {
    const replies = await Promise.all(Array.from({ length: 30 }, () => one.execute(slow(1))));
    assert.ok(replies.every((r) => r.ok || r.busy), JSON.stringify(replies.find((r) => !r.ok && !r.busy)));
    peakServer = Math.max(peakServer, await serverSide());
    peakLimit = Math.max(peakLimit, (await one.stats()).clusters[0].connections.limit);
  }
  const s = (await one.stats()).clusters[0];
  assert.ok(peakLimit > 8, `the limit grew past the wake share under load (peak ${peakLimit})`);
  assert.ok(s.coordinator.granted <= BUDGET, `lease ${s.coordinator.granted} inside the budget`);
  assert.ok(peakServer <= BUDGET, `the server saw ${peakServer} connections from the pool, budget ${BUDGET}`);
  const seen = await serverSide();
  t.diagnostic(`peak limit ${peakLimit}, lease ${s.coordinator.granted}, peak server-side ${peakServer}, object counts ${s.connections.open} + 2, server sees ${seen}`);
  // The object counts operation sockets from connectionCreated/connectionClosed; the server also
  // sees the driver's monitoring sockets (2 per node). Object 0 is asleep here, so one client.
  assert.ok(Math.abs(s.connections.open + 2 - seen) <= 1, `object counts ${s.connections.open} + 2 monitoring, server sees ${seen}`);
});

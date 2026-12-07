// The pool host with the official MongoDB driver against a real server (mongodb-memory-server).
// Run: npm run test:integration   (downloads a MongoDB binary on first run)
import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createPoolHost, edgeClientOptions } from '../../dist/index.js';

let server;
let observer; // a separate client that reads serverStatus

test.before(async () => {
  server = await MongoMemoryServer.create();
  observer = new MongoClient(server.getUri());
  await observer.connect();
});

test.after(async () => {
  await observer?.close();
  await server?.stop();
});

const connectionsNow = async () => (await observer.db('admin').command({ serverStatus: 1 })).connections.current;

// The server counts a closed socket a moment after the client closes it, so a test that just closed
// a client would read a baseline that is still falling. Wait until two reads 100 ms apart agree.
async function settledConnections() {
  let last = await connectionsNow();
  for (let i = 0; i < 40; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    const now = await connectionsNow();
    if (now === last) return now;
    last = now;
  }
  return last;
}

function hostFor({ maxPoolSize = 4, idleMs = 60_000, maxInFlight = 64 } = {}) {
  const events = [];
  const host = createPoolHost({
    open: async () => {
      // A long wait queue: a slow CI machine must not fail a test that is about socket counts.
      const client = new MongoClient(server.getUri(), edgeClientOptions({ maxPoolSize, appName: 'integration', waitQueueTimeoutMS: 60_000 }));
      await client.connect();
      return client;
    },
    close: (client) => client.close(),
    idleMs,
    maxInFlight,
    timing: false,
    onEvent: (event) => events.push(event.type),
  });
  return { host, events };
}

test('100 concurrent requests share one client and at most maxPoolSize sockets', async () => {
  // maxInFlight above the burst: every request is admitted and queues in the driver's pool of 4.
  const { host } = hostFor({ maxPoolSize: 4, maxInFlight: 128 });
  const before = await connectionsNow();
  const handler = async (client) => {
    const coll = client.db('it').collection('items');
    await coll.insertOne({ at: Date.now() });
    return Response.json({ count: await coll.countDocuments() });
  };
  const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => host.serve(new Request(`https://it/${i}`), handler)));
  assert.ok(responses.every((r) => r.status === 200));
  const during = await connectionsNow();
  // maxPoolSize sockets plus the driver's monitoring connections (one or two per server).
  assert.ok(during - before <= 4 + 2, `opened ${during - before} connections`);
  assert.equal(host.stats().connection.opens, 1);
  await host.close();
});

test('the idle close really disconnects, and the next request reconnects', async () => {
  const { host, events } = hostFor({ idleMs: 1000 });
  const before = await settledConnections();
  await host.serve(new Request('https://it/ping'), async (client) => Response.json(await client.db('admin').command({ ping: 1 })));
  assert.ok((await connectionsNow()) > before, 'connected');

  await new Promise((resolve) => setTimeout(resolve, 1500)); // idleMs plus jitter
  assert.deepEqual(events, ['closed']);
  assert.equal(host.stats().connection.open, false);
  // The server sees the sockets go away shortly after close().
  for (let i = 0; i < 100 && (await connectionsNow()) > before; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  // At most the baseline: our sockets are gone (a socket left over from an earlier test may also
  // finish closing meanwhile, so the count can drop below the baseline).
  const after = await connectionsNow();
  assert.ok(after <= before, `no sockets left: the object could hibernate (${after} now, ${before} before)`);

  const again = await host.serve(new Request('https://it/ping'), async (client) => Response.json(await client.db('admin').command({ ping: 1 })));
  assert.equal((await again.json()).ok, 1);
  assert.equal(host.stats().connection.opens, 2, 'opened, closed when idle, opened again');
  await host.close();
});

test('admission: with maxInFlight 2, extra requests are refused before touching MongoDB', async () => {
  const { host } = hostFor({ maxInFlight: 2 });
  let ran = 0;
  const handler = async (client) => {
    ran += 1;
    await client.db('admin').command({ ping: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50)); // hold the slot while the others arrive
    return new Response('ok');
  };
  const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => host.serve(new Request(`https://it/${i}`), handler)));
  const statuses = responses.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 200, 503, 503, 503, 503]);
  assert.equal(ran, 2);
  await host.close();
});

// A Worker that reads and writes MongoDB through a scale-to-zero pool of Durable Objects.
//
//   GET  /items          the latest items
//   POST /items          insert { "name": "…" }
//   GET  /admin/stats    runs on its own object (the admin lane), never queued behind /items
//   GET  /health         cheap check, used by pool.warm()
//
// Deploy: `npx wrangler secret put MONGODB_URI`, then `npx wrangler deploy`.

import { DurableObject } from 'cloudflare:workers';
import { MongoClient } from 'mongodb';
import { createPool, createPoolHost, readPoolConfig, edgeClientOptions } from 'mongo-edge-pool';

// ── Durable Object side ──────────────────────────────────────────────────────────────────────────

// One host per Durable Object instance (a field of the class), never at module scope: Cloudflare
// ties sockets to the Durable Object that opened them, and another object in the same isolate may
// not use them.
function createHost(env) {
  const config = readPoolConfig(env);
  if (config.warnings.length) console.warn(JSON.stringify({ msg: 'pool config', warnings: config.warnings }));
  return createPoolHost({
    open: async () => {
      const client = new MongoClient(env.MONGODB_URI, edgeClientOptions({ appName: 'edge-pool-example', maxPoolSize: 4 }));
      await client.connect();
      return client;
    },
    close: (client) => client.close(),
    idleMs: config.idleMs,
    maxInFlight: config.maxInFlight,
    onEvent: (event) => console.log(JSON.stringify({ msg: `pool ${event.type}`, error: event.error?.message })),
  });
}

const json = (body, status = 200) => Response.json(body, { status });

/** The app: any router works here (Hono, itty-router, …); it receives this object's MongoClient. */
async function handle(request, client, env, host) {
  const url = new URL(request.url);
  const items = client.db(env.MONGODB_DB || 'edge_pool_example').collection('items');

  if (url.pathname === '/health') return json({ ok: true });

  if (url.pathname === '/items' && request.method === 'GET') {
    const list = await items.find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(20).toArray();
    return json({ items: list });
  }

  if (url.pathname === '/items' && request.method === 'POST') {
    const body = await request.json().catch(() => null);
    const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 100) : '';
    if (!name) return json({ error: 'name is required' }, 400);
    await items.insertOne({ name, createdAt: new Date() });
    return json({ ok: true }, 201);
  }

  if (url.pathname === '/admin/stats') {
    return json({ items: await items.estimatedDocumentCount(), host: host.stats() });
  }

  return json({ error: 'not found' }, 404);
}

export class PoolObject extends DurableObject {
  host = createHost(this.env);

  fetch(request) {
    // Pool objects refuse at their limit so the Worker overflows to the next one; the admin object
    // is outside the pool and queues instead.
    const isAdmin = this.ctx.id.equals(this.env.POOL.idFromName('admin'));
    return this.host.serve(request, (client) => handle(request, client, this.env, this.host), { admit: !isAdmin });
  }
}

// ── Worker side ──────────────────────────────────────────────────────────────────────────────────

export default {
  async fetch(request, env) {
    const pool = createPool(env.POOL, readPoolConfig(env));
    if (new URL(request.url).pathname.startsWith('/admin/')) return pool.strip(await pool.object('admin').fetch(request));
    return pool.fetch(request);
  },
};

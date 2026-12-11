// MEP stress: the pool objects, in their own Worker so it can be redeployed under load (chaos step).
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON } from 'mongodb';
import { defineMongoObject } from '../../../dist/db/index.js';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}

// A fake driver: every operation takes DB_MS (default 5 ms) and nothing else, so the pool's own
// routing, admission and RPC costs are what a ramp measures (design doc gate R).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class FakeCursor {
  constructor(ms, n) { this.ms = ms; this.n = n; }
  sort() { return this; } skip() { return this; } project() { return this; }
  limit(n) { this.n = Math.min(this.n, n); return this; }
  async toArray() { await sleep(this.ms); return Array.from({ length: this.n }, (_, i) => ({ _id: i, v: 'x'.repeat(64) })); }
  async *[Symbol.asyncIterator]() { for (const d of await this.toArray()) yield d; }
  async close() {}
}
class FakeClient {
  constructor(uri, opts) { this.ms = Number(globalThis.__DB_MS ?? 5); }
  on() {} async connect() { await sleep(30); return this; } async close() {}
  db() { const ms = this.ms; return { command: async () => (await sleep(ms), { ok: 1 }), collection: () => ({
    findOne: async (f) => (await sleep(ms), { _id: f?._id ?? 1, v: 'x'.repeat(256) }),
    find: (f, o) => new FakeCursor(ms, o?.limit ?? 50),
  }) }; }
}
export class MongoPoolFake extends defineMongoObject({ base: DurableObject, MongoClient: FakeClient, bson: BSON, binding: 'MONGO_POOL_FAKE' }) {}

export default {
  async fetch(request, env) {
    if (request.headers.get('x-bench-key') !== env.BENCH_KEY) return new Response('no', { status: 403 });
    const url = new URL(request.url);
    // /stats?i=N → that object's stats (object 0 includes the pool table)
    const i = Number(url.searchParams.get('i') ?? 0);
    const base = url.searchParams.get('base') ?? 'mongo';
    const stub = env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`${base}-${i}`));
    return Response.json(await stub.stats());
  },
};

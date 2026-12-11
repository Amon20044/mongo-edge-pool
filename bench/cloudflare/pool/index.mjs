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

// Experiment variants (v3 E0/E1): config fixed per class, so no redeploy (and no deferred code
// update, up to 300 s) sits between runs. Budget 1000 per node, the M6 setting.
const variant = (size, binding, { coord = true, instrument = true, adaptiveOverrides } = {}) => {
  const Base = defineMongoObject({ base: DurableObject, MongoClient: FakeClient, bson: BSON, binding, instrument, adaptiveOverrides, coordinator: coord ? {} : false });
  return class extends Base {
    constructor(ctx, env) {
      super(ctx, { ...env, POOL_SIZE: String(size), POOL_MAX_CONNECTIONS: '1000', POOL_MAX_INFLIGHT: '64' });
    }
  };
};
export class FakeS8 extends variant(8, 'FAKE_S8') {}
export class FakeS8Plain extends variant(8, 'FAKE_S8PLAIN', { instrument: false }) {}
export class FakeS16 extends variant(16, 'FAKE_S16') {}
export class FakeS32 extends variant(32, 'FAKE_S32') {}
export class FakeS8NoCoord extends variant(8, 'FAKE_S8NOCOORD', { coord: false }) {}
export class FakeS32NoCoord extends variant(32, 'FAKE_S32NOCOORD', { coord: false }) {}
// E1 single-factor toggles of the adaptive limiter (8 objects, everything else as FakeS8):
export class FakeS8NoLat extends variant(8, 'FAKE_S8NOLAT', { adaptiveOverrides: { tolerance: 1e9 } }) {} // latency signal off
export class FakeS8Win1s extends variant(8, 'FAKE_S8WIN1S', { adaptiveOverrides: { minSamples: 1e9 } }) {} // windows close by time (1 s) only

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

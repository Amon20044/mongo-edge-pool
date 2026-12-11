// One Durable Object: the real MEP pool object (dist/), the real MongoDB driver, its own thread.
import { parentPort, workerData } from 'node:worker_threads';
import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks';
import { MongoClient, BSON } from 'mongodb';
import { defineMongoObject } from '../../dist/db/index.js';
import { makeCaller, namespace, serve, sampler } from './cf.mjs';

const { name, k, mode, env, objectOptions, counters, overload, colo, fakeMs, rpcCpuUs } = workerData;

// Driver pool events per object: what each object's sockets actually did.
const pool = { created: 0, closed: 0, open: 0, maxOpen: 0, ready: [], checkoutFailed: 0, checkoutWaits: [], checkouts: 0 };
const keep = (arr, v, max = 20_000) => (arr.length < max ? arr.push(v) : (arr[Math.floor(Math.random() * max)] = v));
class CountingClient extends MongoClient {
  constructor(uri, opts) {
    super(uri, opts);
    this.on('connectionCreated', () => { pool.created++; pool.open++; pool.maxOpen = Math.max(pool.maxOpen, pool.open); });
    this.on('connectionClosed', () => { pool.closed++; pool.open--; });
    this.on('connectionReady', (e) => keep(pool.ready, e.durationMS ?? -1));
    this.on('connectionCheckedOut', (e) => { pool.checkouts++; keep(pool.checkoutWaits, e.durationMS ?? -1); });
    this.on('connectionCheckOutFailed', () => pool.checkoutFailed++);
  }
}

// The Cloudflare bench's fake driver: every operation takes fakeMs and nothing else.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class FakeClient {
  constructor() { this.ms = fakeMs; }
  on() {} async connect() { await sleep(30); return this; } async close() {}
  db() { const ms = this.ms; return { command: async () => (await sleep(ms), { ok: 1 }), collection: () => ({
    findOne: async (f) => (await sleep(ms), { _id: f?._id ?? 1, v: 'x'.repeat(256) }),
    insertOne: async () => (await sleep(ms), { acknowledged: true, insertedId: 1 }),
  }) }; }
}

class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }

parentPort.once('message', ({ inbound, outbound }) => {
  const tally = { overloadedQueued: 0, overloadedAge: 0 };
  const targets = new Map(outbound.map(([n, kk, port]) => [n, { port, k: kk }]));
  const call = makeCaller(targets, counters, overload, tally);
  const ns = namespace(call, sampler(colo));
  const store = new Map();
  const ctx = {
    id: { name, equals: (o) => o?.name === name, toString: () => name },
    storage: { get: async (key) => structuredClone(store.get(key)), put: async (key, v) => void store.set(key, structuredClone(v)) },
    waitUntil: (p) => void Promise.resolve(p).catch(() => undefined),
  };
  const Cls = defineMongoObject({ base: DurableObject, MongoClient: mode === 'fake' ? FakeClient : CountingClient, bson: BSON, binding: 'MONGO_POOL', instrument: true, ...objectOptions });
  const obj = new Cls(ctx, { ...env, MONGO_POOL: ns });
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  // CPU split (review point 5): event-loop utilization, this thread's CPU time, GC pause time.
  let elu0 = performance.eventLoopUtilization(), cpu0 = process.threadCpuUsage?.() ?? null, gcMs = 0, gcCount = 0;
  new PerformanceObserver((list) => { for (const e of list.getEntries()) { gcMs += e.duration; gcCount += 1; } }).observe({ entryTypes: ['gc'] });
  let wall0 = performance.now();
  const extras = {
    __pg(reset = false) {
      const m = process.memoryUsage();
      const elu = performance.eventLoopUtilization(elu0), cpu = process.threadCpuUsage?.(cpu0 ?? undefined) ?? null, wallMs = performance.now() - wall0;
      const cpuStats = { elu: elu.utilization, cpuMs: cpu ? (cpu.user + cpu.system) / 1000 : null, wallMs, gcMs, gcCount };
      const out = { name, k, cpu: cpuStats, pool: { ...pool, ready: undefined, checkoutWaits: undefined }, readyMs: pool.ready.slice(), checkoutWaitMs: pool.checkoutWaits.slice(), heapMb: m.heapUsed / 2 ** 20, loop: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 }, tally: { ...tally } };
      if (reset) { elu0 = performance.eventLoopUtilization(); cpu0 = process.threadCpuUsage?.() ?? null; gcMs = 0; gcCount = 0; wall0 = performance.now(); pool.ready.length = 0; pool.checkoutWaits.length = 0; pool.checkoutFailed = 0; pool.maxOpen = pool.open; loop.reset(); tally.overloadedAge = 0; }
      return out;
    },
  };
  serve(obj, inbound, counters, k, overload, extras, tally, rpcCpuUs);
  parentPort.postMessage({ ready: name });
});

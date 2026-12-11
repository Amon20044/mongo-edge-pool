#!/usr/bin/env node
// Per-call cost of MEP, in one process, with nothing else running: CPU µs, GC µs and bytes allocated
// per call. Low noise (no threads, no emulator, no network unless --mode driver), so a change of a few
// µs per call is visible. Profile with: node --cpu-prof bench/percall.mjs ...
//
//   node bench/percall.mjs --mode object   # pool object + instant fake driver: MEP object cost only
//   node bench/percall.mjs --mode e2e      # mongoEdge client → object (direct calls): + client/routing/codec
//   node bench/percall.mjs --mode driver   # object + real driver → local mongod (m0.mjs up --ops-per-sec 0): + driver
//   node bench/percall.mjs --mode refuse   # object at gate limit 1, calls not waiting: cost of a refusal
// Options: --calls 200000 --conc 32 --reps 5
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import v8 from 'node:v8';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { MongoClient, BSON } from 'mongodb';
import { defineMongoObject, mongoEdge, bsonCodec, bsonBinaryCodec, PROTOCOL_VERSION } from '../dist/db/index.js';

const { values: o } = parseArgs({ options: { mode: { type: 'string', default: 'object' }, calls: { type: 'string', default: '200000' }, conc: { type: 'string', default: '32' }, codec: { type: 'string', default: 'ejson' }, reps: { type: 'string', default: '5' } } });
const mode = o.mode, N = Number(o.calls), K = Number(o.conc);

const doc = { _id: 1, n: 1, team: 1, v: 'x'.repeat(256), at: new Date(0) };
class InstantClient {
  on() {} async connect() { return this; } async close() {}
  db() { return { collection: () => ({ findOne: async (f) => ({ ...doc, _id: f?._id ?? 1 }) }), command: async () => ({ ok: 1 }) }; }
}
class Base { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }

const uri = mode === 'driver' ? JSON.parse(readFileSync(new URL('./playground/.data/m0.json', import.meta.url))).uri : 'mongodb://fake';
const codec = o.codec === 'binary' ? bsonBinaryCodec(BSON) : bsonCodec(BSON);
const Pool = defineMongoObject({ codec, base: Base, MongoClient: mode === 'driver' ? MongoClient : InstantClient, bson: BSON, coordinator: false, ...(mode === 'refuse' ? { clientOptions: { maxPoolSize: 1 } } : {}) });
const env = { MONGODB_URI: uri, POOL_SIZE: '1', POOL_MAX_INFLIGHT: mode === 'refuse' ? '1' : '4096' };
const obj = new Pool({ storage: null, waitUntil: () => {} }, env);
const request = (i) => ({ v: PROTOCOL_VERSION, uri, db: 'mep_playground', budgetMs: 10_000, ...(mode === 'refuse' ? {} : { wait: true }), calls: [{ coll: 'items', op: 'findOne', args: codec.encode([{ _id: i % 5000 }]) }] });

let call;
if (mode === 'e2e') {
  // A namespace whose stubs call the object directly (no clone, no latency): only the client's own work is added.
  const ns = { idFromName: (name) => ({ name, toString: () => name }), get: () => obj };
  const edge = mongoEdge({ pool: ns, uri, size: 1, bson: BSON, codec, location: undefined, timeoutMs: 10_000 });
  const items = edge.db('mep_playground').collection('items');
  call = (i) => items.findOne({ _id: i % 5000 });
} else {
  call = (i) => obj.execute(request(i)).then((r) => { if (!r.ok && !(mode === 'refuse' && r.busy)) throw new Error(JSON.stringify(r.error ?? r)); return r; });
}

let gcMs = 0;
new PerformanceObserver((l) => { for (const e of l.getEntries()) gcMs += e.duration; }).observe({ entryTypes: ['gc'] });

async function run(n) {
  let i = 0, ok = 0, refused = 0;
  const worker = async () => { while (i < n) { const r = await call(i++); if (r && r.ok === false) refused++; else ok++; } };
  const gcp = new v8.GCProfiler(); gcp.start();
  const gc0 = gcMs, cpu0 = process.cpuUsage(), elu0 = performance.eventLoopUtilization(), t0 = performance.now();
  await Promise.all(Array.from({ length: K }, worker));
  const wall = performance.now() - t0, cpu = process.cpuUsage(cpu0), elu = performance.eventLoopUtilization(elu0);
  const stats = gcp.stop().statistics;
  let alloc = 0, prevAfter = null;
  for (const s of stats) { const before = s.beforeGC.heapStatistics.usedHeapSize, after = s.afterGC.heapStatistics.usedHeapSize; if (prevAfter !== null) alloc += Math.max(0, before - prevAfter); prevAfter = after; }
  return { n, ok, refused, cpuUsPerCall: ((cpu.user + cpu.system) / n), gcUsPerCall: ((gcMs - gc0) * 1000) / n, bytesPerCall: stats.length > 1 ? alloc / n : null, callsPerCpuSec: n / ((cpu.user + cpu.system) / 1e6), wallMs: wall, elu: elu.utilization, gcs: stats.length };
}

await run(Math.min(20_000, N)); // warm-up (JIT, connections)
const rows = [];
for (let r = 0; r < Number(o.reps); r++) rows.push(await run(N));
const med = (k) => { const v = rows.map((x) => x[k]).filter((x) => x !== null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
const rng = (k) => { const v = rows.map((x) => x[k]).filter((x) => x !== null); return v.length ? `${Math.min(...v).toFixed(1)}–${Math.max(...v).toFixed(1)}` : '—'; };
console.log(`percall ${mode} codec ${o.codec}: ${o.reps} reps × ${N} calls, conc ${K}, node ${process.version}`);
console.log(`  CPU µs/call median ${med('cpuUsPerCall').toFixed(1)} (range ${rng('cpuUsPerCall')}) | GC µs/call ${med('gcUsPerCall').toFixed(1)} (${rng('gcUsPerCall')}) | bytes allocated/call ${med('bytesPerCall')?.toFixed(0) ?? '—'} (${rng('bytesPerCall')}) | calls per CPU-second ${med('callsPerCpuSec').toFixed(0)} | ELU ${med('elu').toFixed(2)}${mode === 'refuse' ? ` | refused ${rows[0].refused}/${rows[0].n}` : ''}`);
process.exit(0);

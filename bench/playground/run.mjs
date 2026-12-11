#!/usr/bin/env node
// MEP playground: Cloudflare Workers + Durable Objects emulated locally (cf.mjs), real MEP code (dist/),
// real MongoDB: the local M0 stand-in (m0.mjs, default) or any URI (--target atlas | --uri).
// Costs nothing on Cloudflare. Against Atlas M0 it uses the free tier's own quota.
//
//   node bench/playground/run.mjs --size 8 --budget 500 --steps 50,100,200,400 --step-sec 20 --mix sin:0.4,bom:0.4,del:0.2
//   node bench/playground/run.mjs --mode fake --size 8 --budget 1000 --steps 1600,4800     # calibration vs Cloudflare E1
//
// Reports per step, never mixed: offered rate; accepted (ok/s, % of offered); goodput (ok within --slo);
// refusals (busy) and errors; end-to-end latency (user last mile + Worker→DO→MongoDB); database
// side (data ops/s, connections per node, connections created); MEP side (sockets per object, gate
// limits, socket checkout waits, event-loop delay, heap); client side (attempts per call, overloads).
import { MessageChannel, Worker } from 'node:worker_threads';
import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { REGIONS, OVERLOAD } from './constraints.mjs';
import { makeCaller, namespace, sampler } from './cf.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const { values: a } = parseArgs({
  options: {
    target: { type: 'string', default: 'm0' }, // m0 | atlas
    uri: { type: 'string' },
    mode: { type: 'string', default: 'real' }, // real | fake
    size: { type: 'string', default: '8' },
    budget: { type: 'string', default: '500' }, // POOL_MAX_CONNECTIONS (per node, for the whole pool)
    inflight: { type: 'string', default: '64' }, // POOL_MAX_INFLIGHT
    'idle-ms': { type: 'string', default: '30000' },
    steps: { type: 'string', default: '50,100,200' },
    'step-sec': { type: 'string', default: '20' },
    gens: { type: 'string', default: '4' },
    isolates: { type: 'string', default: '24' },
    mix: { type: 'string', default: 'sin:0.4,bom:0.4,del:0.2' },
    write: { type: 'string', default: '0.05' },
    slo: { type: 'string', default: '500' },
    'timeout-ms': { type: 'string', default: '10000' },
    'max-queued': { type: 'string', default: String(OVERLOAD.maxQueued.value) },
    'max-queue-age-ms': { type: 'string', default: String(OVERLOAD.maxQueueAgeMs.value) },
    'fake-ms': { type: 'string', default: '5' },
    coord: { type: 'string', default: '1' },
    after: { type: 'string', default: '0' },
    ids: { type: 'string', default: '5000' },
    label: { type: 'string', default: 'run' },
    'object-connections': { type: 'string', default: '' }, // POOL_OBJECT_CONNECTIONS ('' = automatic)
    'host-load': { type: 'string', default: '0' }, // 1: objects report 2.x host load (B2 A/B only)
    'queue-ms': { type: 'string', default: '' }, // mongoEdge queueMs ('' = MEP default)
    reserve: { type: 'string', default: '' }, // POOL_RESERVE_CONNECTIONS ('' = MEP default)
    'rpc-cpu-us': { type: 'string', default: '0' }, // calibrated per-call CPU on the object thread (0 = Node's own cost only)
    batch: { type: 'string', default: '1' }, // 0: no findById / insert micro-batching in the objects
    adaptive: { type: 'string', default: '' }, // JSON overrides for the objects' adaptive limit, e.g. '{"tolerance":1e9}'
  },
});
const n = (k) => Number(a[k]);
const size = n('size'), gens = n('gens');
const overload = { maxQueued: n('max-queued'), maxQueueAgeMs: n('max-queue-age-ms') };

// ── target database ───────────────────────────────────────────────────────────────────────────────
const dbName = 'mep_playground';
let uri = a.uri;
let m0 = null;
if (!uri && a.target === 'm0') {
  m0 = JSON.parse(readFileSync(join(HERE, '.data/m0.json'), 'utf8'));
  uri = m0.uri;
} else if (!uri && a.target === 'atlas') {
  const line = readFileSync(join(HERE, '../../../Backend/.env.staging'), 'utf8').split('\n').find((l) => l.startsWith('MONGODB_URL='));
  const raw = line.slice('MONGODB_URL='.length).replace(/^"|"$/g, '');
  const u = new URL(raw);
  u.pathname = `/${dbName}`;
  uri = u.toString();
}
if (a.mode === 'fake') uri = 'fake://db';

// ── observer: connections and data ops on the database side ───────────────────────────────────────
let observer = null;
async function observe() {
  if (a.mode === 'fake') return null;
  if (m0) {
    const s = await (await fetch(`http://127.0.0.1:${m0.statsPort}`)).json();
    return { at: s.at, nodes: s.nodes.map((x) => ({ current: x.connections.current, totalCreated: x.connections.totalCreated, ops: x.opcounters })), proxy: s.proxy };
  }
  observer ??= await new MongoClient(uri, { maxPoolSize: 1, appName: 'mep-playground-observer' }).connect();
  const s = await observer.db('admin').command({ serverStatus: 1 });
  return { at: Date.now(), nodes: [{ current: s.connections?.current, totalCreated: s.connections?.totalCreated, ops: s.opcounters }], proxy: null };
}
const dataOps = (o) => (o.proxy ? o.proxy.dataOps : o.nodes.reduce((s, x) => s + (x.ops ? x.ops.query + x.ops.insert + x.ops.update + x.ops.delete + x.ops.getmore : 0), 0));

if (a.mode === 'real') {
  const c = await new MongoClient(uri, { maxPoolSize: 2 }).connect();
  const items = c.db(dbName).collection('items');
  if ((await items.estimatedDocumentCount()) < n('ids')) {
    const docs = Array.from({ length: n('ids') }, (_, i) => ({ _id: i, n: i, team: i % 50, v: 'x'.repeat(256), at: new Date() }));
    for (let i = 0; i < docs.length; i += 1000) await items.insertMany(docs.slice(i, i + 1000), { ordered: false }).catch(() => undefined);
  }
  await c.close();
}

// ── emulated Cloudflare: objects and generator isolates ───────────────────────────────────────────
const fnv1a = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; };
const prefix = `pg${Date.now().toString(36)}`;
const names = Array.from({ length: size }, (_, i) => `${prefix}-${fnv1a(uri).toString(36)}-${i}`);
const env = { POOL_SIZE: String(size), POOL_MAX_CONNECTIONS: String(n('budget')), POOL_MAX_INFLIGHT: String(n('inflight')), POOL_IDLE_MS: String(n('idle-ms')), MONGODB_URI: uri, ...(a.reserve !== '' ? { POOL_RESERVE_CONNECTIONS: a.reserve } : {}), ...(a['object-connections'] !== '' ? { POOL_OBJECT_CONNECTIONS: a['object-connections'] } : {}) };
const counters = new Int32Array(new SharedArrayBuffer(8 * size));
const mix = a.mix.split(',').map((p) => p.split(':')).map(([c, w]) => [c, Number(w)]);
const coloFor = (i, total) => { let x = (i + 0.5) / total; for (const [c, w] of mix) { if (x < w) return c; x -= w; } return mix.at(-1)[0]; };

// Callers: every generator thread, every object (peers + pool-0) and this thread (stats).
const callers = [...Array.from({ length: gens }, (_, g) => `gen${g}`), ...names, 'main'];
const inbound = names.map(() => []);
const outbound = Object.fromEntries(callers.map((c) => [c, []]));
names.forEach((name, k) => {
  for (const c of callers) {
    const ch = new MessageChannel();
    inbound[k].push(ch.port1);
    outbound[c].push([name, k, ch.port2]);
  }
});

const objects = names.map((name, k) => new Worker(new URL('./object-thread.mjs', import.meta.url), {
  workerData: { name, k, mode: a.mode, env, objectOptions: { ...(a.coord === '1' ? {} : { coordinator: false }), ...(a.batch === '0' ? { batch: false } : {}), ...(a.adaptive ? { adaptiveOverrides: JSON.parse(a.adaptive) } : {}), ...(a['host-load'] === '1' ? { experimentHostLoad: true } : {}) }, counters, overload, colo: REGIONS.sin, fakeMs: n('fake-ms'), rpcCpuUs: n('rpc-cpu-us') },
  resourceLimits: { maxOldGenerationSizeMb: 128 },
}));
await Promise.all(objects.map((w, k) => new Promise((res, rej) => {
  w.once('message', res); w.once('error', rej);
  w.postMessage({ inbound: inbound[k], outbound: outbound[names[k]] }, [...inbound[k], ...outbound[names[k]].map((x) => x[2])]);
})));
for (const w of objects) w.on('error', (e) => console.error('object thread died:', e.message));

const perGen = Math.ceil(n('isolates') / gens);
const genWorkers = Array.from({ length: gens }, (_, g) => {
  const isolates = Array.from({ length: perGen }, (_, j) => coloFor(g * perGen + j, perGen * gens));
  return new Worker(new URL('./gen-thread.mjs', import.meta.url), { workerData: { g, isolates, uri, env, edge: { size, cells: 1, prefix, timeoutMs: n('timeout-ms'), ...(a['queue-ms'] !== '' ? { queueMs: n('queue-ms') } : {}) }, counters, overload, regions: REGIONS, dbName } });
});
await Promise.all(genWorkers.map((w, g) => new Promise((res) => {
  w.once('message', res);
  w.postMessage({ outbound: outbound[`gen${g}`] }, outbound[`gen${g}`].map((x) => x[2]));
})));

const call = makeCaller(new Map(outbound.main.map(([nm, k, port]) => [nm, { port, k }])), counters, overload);
const ns = namespace(call, () => 0);
const objStats = (reset) => Promise.all(names.map(async (nm) => ({ ...(await ns.getByName(nm).__pg(reset)), mep: await ns.getByName(nm).stats() })));

// ── steps ─────────────────────────────────────────────────────────────────────────────────────────
const pct = (arr, p) => { if (!arr.length) return null; const s = Float64Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const r1 = (x) => (x === null || x === undefined ? '-' : x < 10 ? x.toFixed(1) : Math.round(x));
const results = [];
console.log(`playground ${a.label}: mode ${a.mode} target ${a.mode === 'fake' ? 'fake driver' : m0 ? 'local M0 stand-in' : 'remote URI'} | objects ${size} budget ${a.budget} inflight ${a.inflight} | gens ${gens} isolates ${perGen * gens} mix ${a.mix} | slo ${a.slo} ms | overload thresholds (assumed) ${JSON.stringify(overload)} | hostLoad ${a['host-load']} | queueMs ${a['queue-ms'] || 'default'} | reserve ${a.reserve || 'default'} | rpc-cpu-us ${a['rpc-cpu-us']} | batch ${a.batch} adaptive ${a.adaptive || 'default'}`);
if (m0) console.log(`  M0 stand-in: ${JSON.stringify(m0.cfg)}`);
await objStats(true);

for (const rate of a.steps.split(',').map(Number)) {
  const o0 = await observe();
  let peak = o0 ? o0.nodes.map((x) => x.current) : [];
  let polling = true;
  const poller = (async () => { while (polling) { await new Promise((r) => setTimeout(r, 1000)); const o = await observe().catch(() => null); if (o) peak = peak.map((p, i) => Math.max(p, o.nodes[i]?.current ?? 0)); } })();
  // CPU budget of the whole setup for this step: every thread here, plus the proxy process and mongods.
  const psCpu = () => { if (!m0) return 0; try { return execSync(`ps -o time= -p ${m0.pids.join(',')}`).toString().trim().split('\n').reduce((s2, t) => { const [mm, ss] = t.trim().split(':'); return s2 + Number(mm) * 60 + Number(ss); }, 0); } catch { return 0; } };
  const ext0 = psCpu(), main0 = process.threadCpuUsage();
  const t0 = performance.now();
  const parts = await Promise.all(genWorkers.map((w) => new Promise((res) => { w.once('message', (m) => res(m.result)); w.postMessage({ run: { rate: rate / gens, sec: n('step-sec'), writeFrac: n('write'), ids: n('ids'), slo: n('slo') } }); })));
  const wall = (performance.now() - t0) / 1000;
  const extCpuSec = psCpu() - ext0, mainCpu = process.threadCpuUsage(main0);
  polling = false; await poller;
  const o1 = await observe();
  const objs = await objStats(true);
  const sec = n('step-sec');
  const sum = (f) => parts.reduce((s, p) => s + f(p), 0);
  const out = { sent: sum((p) => p.out.sent), ok: sum((p) => p.out.ok), okInSlo: sum((p) => p.out.okInSlo), busy: sum((p) => p.out.busy), timeout: sum((p) => p.out.timeout), other: sum((p) => p.out.other) };
  const errors = {}; for (const p of parts) for (const [k, v] of Object.entries(p.out.errors)) errors[k] = (errors[k] ?? 0) + v;
  const all = parts.flatMap((p) => p.lat.all);
  const byColo = {}; for (const p of parts) for (const [c, v] of Object.entries(p.lat.byColo)) (byColo[c] ??= []).push(...v);
  const tr = {}; for (const p of parts) for (const [k, v] of Object.entries(p.trace)) tr[k] = (tr[k] ?? 0) + v;
  const waits = objs.flatMap((x) => x.checkoutWaitMs), ready = objs.flatMap((x) => x.readyMs);
  const limits = objs.map((x) => x.mep?.clusters?.[0]?.connections?.limit).filter((x) => typeof x === 'number').sort((p, q) => p - q);
  const row = {
    rate, sec, wall, out, errors,
    latency: { p50: pct(all, 50), p95: pct(all, 95), p99: pct(all, 99), byColo: Object.fromEntries(Object.entries(byColo).map(([c, v]) => [c, { n: v.length, p50: pct(v, 50), p95: pct(v, 95), p99: pct(v, 99) }])) },
    db: o0 && o1 ? { dataOpsPerSec: (dataOps(o1) - dataOps(o0)) / wall, peakConnections: peak, endConnections: o1.nodes.map((x) => x.current), createdDuringStep: o1.nodes.map((x, i) => x.totalCreated - o0.nodes[i].totalCreated), proxy: o1.proxy && o0.proxy ? { cooldowns: o1.proxy.cooldowns - o0.proxy.cooldowns, cooledOps: o1.proxy.cooledOps - o0.proxy.cooledOps, bytesIn: o1.proxy.bytesIn - o0.proxy.bytesIn, bytesOut: o1.proxy.bytesOut - o0.proxy.bytesOut } : null } : null,
    objects: objs.map((x) => ({ k: x.k, cpu: x.cpu, socketsMax: x.pool.maxOpen, socketsOpen: x.pool.open, created: x.pool.created, checkoutFailed: x.pool.checkoutFailed, heapMb: x.heapMb, loop: x.loop, tally: x.tally, mep: x.mep })),
    checkoutWaitMs: { p50: pct(waits, 50), p95: pct(waits, 95), p99: pct(waits, 99), n: waits.length },
    connectMs: { p50: pct(ready, 50), p95: pct(ready, 95), n: ready.length },
    gateLimits: limits,
    client: tr,
    genDrift: { p99: Math.max(...parts.map((p) => p.drift.p99)), max: Math.max(...parts.map((p) => p.drift.max)) },
  };
  results.push(row);
  const pctOf = (x) => ((100 * x) / Math.max(1, out.sent)).toFixed(1);
  console.log(`\n  offered ${rate}/s for ${sec}s (wall ${wall.toFixed(1)}s): ok ${pctOf(out.ok)}% of offered, ${(out.ok / wall).toFixed(1)}/s over wall | goodput ≤${a.slo}ms ${(out.okInSlo / wall).toFixed(1)}/s | busy ${pctOf(out.busy)}% timeout ${pctOf(out.timeout)}% other ${pctOf(out.other)}%`);
  console.log(`    e2e ms p50/p95/p99 ${r1(row.latency.p50)}/${r1(row.latency.p95)}/${r1(row.latency.p99)} | by colo p95: ${Object.entries(row.latency.byColo).map(([c, v]) => `${c} ${r1(v.p95)} (n ${v.n})`).join(', ')}`);
  if (row.db) console.log(`    database: data ops ${row.db.dataOpsPerSec.toFixed(1)}/s | connections per node peak ${row.db.peakConnections.join('/')} end ${row.db.endConnections.join('/')} | created ${row.db.createdDuringStep.join('/')}${row.db.proxy ? ` | M0 cooldowns ${row.db.proxy.cooldowns}, ops held ${row.db.proxy.cooledOps}, MB in/out ${(row.db.proxy.bytesIn / 2 ** 20).toFixed(1)}/${(row.db.proxy.bytesOut / 2 ** 20).toFixed(1)}` : ''}`);
  console.log(`    MEP objects: sockets max per object ${row.objects.map((x) => x.socketsMax).join(',')} (Σ ${row.objects.reduce((s, x) => s + x.socketsMax, 0)}) | gate limits ${limits.length ? `${limits[0]}/${limits[Math.floor(limits.length / 2)]}/${limits.at(-1)}` : '-'} | socket checkout wait p50/p95/p99 ${r1(row.checkoutWaitMs.p50)}/${r1(row.checkoutWaitMs.p95)}/${r1(row.checkoutWaitMs.p99)} ms, failed ${row.objects.reduce((s, x) => s + x.checkoutFailed, 0)} | connect p50 ${r1(row.connectMs.p50)} ms (n ${row.connectMs.n})`);
  console.log(`    loop delay max per object ${row.objects.map((x) => r1(x.loop.max)).join(',')} ms | heap max ${r1(Math.max(...row.objects.map((x) => x.heapMb)))} MB | overloaded (queue/age) ${row.objects.reduce((s, x) => s + x.tally.overloadedAge, 0)} age | client attempts per offered ${(tr.attempts / Math.max(1, tr.offered)).toFixed(2)} per accepted ${(tr.attempts / Math.max(1, tr.calls)).toFixed(2)} waits ${tr.waitAttempts} spills ${tr.spillAttempts} refused ${tr.refused} overloaded ${tr.overloaded} | gen drift p99 ${r1(row.genDrift.p99)} max ${r1(row.genDrift.max)}`);
  const cpus = row.objects.map((x) => x.cpu).filter(Boolean);
  const objCores = cpus.reduce((s2, c) => s2 + (c.cpuMs ?? 0), 0) / 1000 / wall, genCores = parts.reduce((s2, p) => s2 + (p.cpuMs ?? 0), 0) / 1000 / wall;
  row.cpuBudget = { objectCores: objCores, generatorCores: genCores, mainCores: (mainCpu.user + mainCpu.system) / 1e6 / wall, proxyAndMongodCores: extCpuSec / wall, machineCores: (await import('node:os')).cpus().length };
  console.log(`    CPU budget (cores): objects ${objCores.toFixed(2)} | generators ${genCores.toFixed(2)} | main ${row.cpuBudget.mainCores.toFixed(2)} | proxy+mongod ${row.cpuBudget.proxyAndMongodCores.toFixed(2)} | total ${(objCores + genCores + row.cpuBudget.mainCores + row.cpuBudget.proxyAndMongodCores).toFixed(2)} of ${row.cpuBudget.machineCores} | CPU µs per successful call (objects) ${((cpus.reduce((s2, c) => s2 + (c.cpuMs ?? 0), 0) * 1000) / Math.max(1, out.ok)).toFixed(0)}`);
  if (cpus.length) console.log(`    object threads: ELU max ${Math.max(...cpus.map((c) => c.elu)).toFixed(2)} mean ${(cpus.reduce((s2, c) => s2 + c.elu, 0) / cpus.length).toFixed(2)} | CPU ms/s per object max ${Math.max(...cpus.map((c) => (c.cpuMs ?? 0) / (c.wallMs / 1000))).toFixed(0)} | CPU µs per offered call ${((cpus.reduce((s2, c) => s2 + (c.cpuMs ?? 0), 0) * 1000) / Math.max(1, out.sent)).toFixed(0)} | GC ms/s max ${Math.max(...cpus.map((c) => c.gcMs / (c.wallMs / 1000))).toFixed(1)} | load ${(await import('node:os')).loadavg()[0].toFixed(1)}`);
  const top = Object.entries(errors).sort((p, q) => q[1] - p[1]).slice(0, 4);
  if (top.length) console.log(`    errors ${JSON.stringify(Object.fromEntries(top))}`);
}

if (n('after') > 0) {
  console.log(`\n  idle ${a.after}s: connections per node every 5 s`);
  for (let t = 0; t < n('after'); t += 5) { await new Promise((r) => setTimeout(r, 5000)); const o = await observe(); console.log(`    +${t + 5}s ${o.nodes.map((x) => x.current).join('/')}`); }
}

mkdirSync(join(HERE, 'results'), { recursive: true });
const file = join(HERE, 'results', `${a.label}-${prefix}.json`);

writeFileSync(file, JSON.stringify({ commit: execSync('git rev-parse --short HEAD', { cwd: HERE }).toString().trim(), dirty: execSync('git status --porcelain src', { cwd: HERE }).toString().trim() !== '', loadavgAtEnd: (await import('node:os')).loadavg(), args: a, overload, regions: REGIONS, m0: m0?.cfg ?? null, names, results }, null, 1));
console.log(`\n  saved ${file}`);
await observer?.close();
for (const w of [...objects, ...genWorkers]) await w.terminate();
process.exit(0);

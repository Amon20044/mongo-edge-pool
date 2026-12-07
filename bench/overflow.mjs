#!/usr/bin/env node
// Progressive overflow and scale to zero, with real sockets to a real MongoDB.
//
// The whole pool runs in this process. A fake Durable Object namespace gives every object name its
// own createPoolHost and its own MongoClient (edgeClientOptions), as separate Durable Objects would
// have. createPool(...).fetch() routes into it exactly as it does in a Worker. One router stands in
// for one Worker isolate: real deployments have many isolates, each with its own busy hints.
//
// Load is a closed loop of virtual clients that ramps up in steps, steps down, then stops. Each
// request holds its slot for one findOne plus a fixed delay (--latency-ms, default 25) that stands in
// for the round trip to a remote cluster, so a small maxInFlight fills up and requests overflow. A
// client whose request gets a final 503 (every object it tried was full) waits for Retry-After (1 s).
// After the load stops, the script keeps sampling so you can watch the objects close their clients
// after idleMs (with up to 20 % jitter) and the server's open connections drop back to the baseline.
//
// Run: node bench/overflow.mjs [--steps 1,4,8,16,32,48,4] [--step 5] [--size 4] [--max-inflight 8]
//        [--idle-ms 2000] [--latency-ms 25] [--max-pool-size 4] [--after 6] [--out file.json]

import { randomInt } from 'node:crypto';
import { createPool, createPoolHost, edgeClientOptions, readPoolConfig } from '../dist/index.js';
import { environment, flags, msSince, parseServerTiming, percentiles, printHelp, round, sleep, startMongo, stubLocationLookup, table, waitForConnections, writeResult } from './lib.mjs';

const { values: opt, help } = flags({
  steps: { type: 'list', default: [1, 4, 8, 16, 32, 48, 4] },
  step: { type: 'number', default: 5 },
  size: { type: 'number', default: 4 },
  'max-inflight': { type: 'number', default: 8 },
  'idle-ms': { type: 'number', default: 2000 },
  'latency-ms': { type: 'number', default: 25 },
  'max-pool-size': { type: 'number', default: 4 },
  after: { type: 'number', default: 6 },
  docs: { type: 'number', default: 1000 },
  out: { type: 'string' },
});
if (help) printHelp(`
node bench/overflow.mjs [options]

  --steps <list>         virtual clients per step (default 1,4,8,16,32,48,4), then 0
  --step <s>             seconds per step (default 5)
  --size <n>             POOL_SIZE (default 4)
  --max-inflight <n>     POOL_MAX_INFLIGHT per object (default 8)
  --idle-ms <ms>         POOL_IDLE_MS (default 2000)
  --latency-ms <ms>      extra time each request holds its slot (default 25)
  --max-pool-size <n>    MongoClient maxPoolSize per object (default 4)
  --after <s>            seconds to watch after the load stops (default 6)
  --out <file>           result JSON path (default bench/results/overflow-<time>.json)
`);

// The pool settings come through readPoolConfig, as they would from Worker vars.
const config = readPoolConfig({ POOL_SIZE: String(opt.size), POOL_MAX_INFLIGHT: String(opt['max-inflight']), POOL_IDLE_MS: String(opt['idle-ms']) });
if (config.warnings.length) throw new Error(config.warnings.join('\n'));

stubLocationLookup();
const mongo = await startMongo();
const { MongoClient, uri } = mongo;
{
  const items = mongo.observer.db('bench').collection('items');
  await items.deleteMany({});
  await items.insertMany(Array.from({ length: opt.docs }, (_, i) => ({ _id: i, name: `item-${i}`, price: i % 1000 })));
}
const env = environment(mongo.info);
const baseline = (await mongo.connections()).current;
const t0 = Date.now();
const since = () => round((Date.now() - t0) / 1000, 2);

// ── The fake Durable Object namespace: one host and one MongoClient per object ───────────────────
const objects = new Map(); // name → { host, events }
function objectFor(name) {
  let object = objects.get(name);
  if (object) return object;
  const events = [];
  const host = createPoolHost({
    open: async () => {
      const client = new MongoClient(uri, edgeClientOptions({ appName: `bench-${name}`, maxPoolSize: opt['max-pool-size'] }));
      await client.connect();
      events.push({ type: 'opened', at: since() });
      return client;
    },
    close: (client) => client.close(),
    idleMs: config.idleMs,
    maxInFlight: config.maxInFlight,
    onEvent: (event) => events.push({ type: event.type, at: since(), error: event.error ? String(event.error) : undefined }),
  });
  object = { host, events };
  objects.set(name, object);
  return object;
}

const handler = async (client) => {
  const doc = await client.db('bench').collection('items').findOne({ _id: randomInt(opt.docs) });
  await sleep(opt['latency-ms']);
  return Response.json(doc);
};

const namespace = {
  idFromName: (name) => ({ name }),
  get: (id) => ({ fetch: (request) => objectFor(id.name).host.serve(request, handler) }),
};
const pool = createPool(namespace, config);
const names = Array.from({ length: config.size }, (_, i) => `pool-${i}`);
const awake = () => names.filter((name) => objects.get(name)?.host.stats().connection.open);

// ── Sampling: awake objects and open server connections every 100 ms ───────────────────────────
const samples = [];
let sampling = true;
const sampler = (async () => {
  while (sampling) {
    let open = null;
    try {
      open = (await mongo.connections()).current - baseline;
    } catch {
      // try again next tick
    }
    samples.push({ at: since(), awake: awake(), openConnections: open });
    await sleep(100);
  }
})();

// ── Load ────────────────────────────────────────────────────────────────────────────────────────
const steps = [];
let target = 0;
let current = null; // the step bucket completions go to
const alive = new Set(); // ids of running virtual clients

async function virtualClient(id) {
  alive.add(id);
  try {
    while (id < target) {
      const start = process.hrtime.bigint();
      let wait = 0;
      const bucket = current;
      try {
        const response = await pool.fetch(new Request(`https://pool.internal/items/${id}`));
        await response.arrayBuffer();
        const ms = msSince(start);
        const timing = parseServerTiming(response.headers.get('server-timing'));
        const edge = timing.find((t) => t.name === 'edge');
        const overflow = timing.find((t) => t.name === 'overflow');
        bucket.responses += 1;
        if (overflow) bucket.overflowed += 1;
        if (edge?.desc) bucket.servedBy[edge.desc] = (bucket.servedBy[edge.desc] ?? 0) + 1;
        if (response.status === 503) {
          bucket.busy += 1;
          wait = Number(response.headers.get('retry-after') ?? 1) * 1000;
        } else if (response.ok) {
          bucket.ok += 1;
          bucket.latencies.push(ms);
        } else bucket.errors += 1;
      } catch {
        bucket.errors += 1;
        wait = 10;
      }
      if (wait) await sleep(wait);
    }
  } finally {
    alive.delete(id);
  }
}

console.log(`MongoDB ${mongo.info.mongodbServer}, driver ${mongo.info.mongodbDriver}, Node ${process.version}`);
console.log(`pool: size ${config.size}, maxInFlight ${config.maxInFlight}/object, maxAttempts ${config.maxAttempts}, busyRatio ${config.busyRatio}, idleMs ${config.idleMs}; maxPoolSize ${opt['max-pool-size']}/object; +${opt['latency-ms']} ms per request\n`);

for (const concurrency of opt.steps) {
  const bucket = { concurrency, startedAt: since(), responses: 0, ok: 0, busy: 0, errors: 0, overflowed: 0, servedBy: {}, latencies: [] };
  current = bucket;
  target = concurrency;
  for (let id = 0; id < concurrency; id += 1) if (!alive.has(id)) virtualClient(id);
  await sleep(opt.step * 1000);
  bucket.endedAt = since();
  steps.push(bucket);
  const s = summarizeStep(bucket);
  console.log(`clients ${String(concurrency).padStart(3)}  ${String(s.rps).padStart(6)} ok/s  overflow ${s.overflowPct}%  503 ${s.busyPct}%  p95 ${s.p95} ms  awake ${s.awakeMax}  open conns ${s.openMax}  served ${JSON.stringify(s.servedBy)}`);
}

// Stop: let in-flight requests finish (they still count toward the last step), then watch.
target = 0;
const stoppedAt = since();
while (alive.size > 0) await sleep(10);
console.log(`\nload stopped at t=${stoppedAt}s; watching for ${opt.after}s`);
const afterStart = samples.length;
await sleep(opt.after * 1000);
sampling = false;
await sampler;
const afterSamples = samples.slice(afterStart);

function summarizeStep(bucket) {
  const inStep = samples.filter((x) => x.at >= bucket.startedAt && x.at <= (bucket.endedAt ?? Infinity));
  const lat = percentiles(bucket.latencies);
  const seconds = (bucket.endedAt ?? since()) - bucket.startedAt;
  const last = inStep.at(-1);
  return {
    concurrency: bucket.concurrency,
    startedAtS: bucket.startedAt,
    seconds: round(seconds, 1),
    responses: bucket.responses,
    ok: bucket.ok,
    rps: Math.round(bucket.ok / seconds),
    overflowPct: bucket.responses ? round((100 * bucket.overflowed) / bucket.responses, 1) : 0,
    busyPct: bucket.responses ? round((100 * bucket.busy) / bucket.responses, 1) : 0,
    errors: bucket.errors,
    p50: lat.p50,
    p95: lat.p95,
    p99: lat.p99,
    awakeMax: Math.max(0, ...inStep.map((x) => x.awake.length)),
    awakeAtEnd: last ? last.awake.length : null,
    openMax: Math.max(0, ...inStep.map((x) => x.openConnections ?? 0)),
    servedBy: Object.fromEntries(Object.entries(bucket.servedBy).sort()),
  };
}

const stepRows = steps.map(summarizeStep);
// One row per 500 ms after the stop.
const timeline = [];
for (const x of afterSamples) {
  const rel = round(x.at - stoppedAt, 1);
  if (timeline.length && rel - timeline.at(-1).afterStopS < 0.5) continue;
  timeline.push({ afterStopS: rel, awake: x.awake.length, awakeObjects: x.awake.join(' ') || '(none)', openConnections: x.openConnections });
}
// When each object opened and closed its client, and the load step that was running at the time.
const stepAt = (at) => (at >= stoppedAt ? 'stopped' : String(steps.findLast((b) => b.startedAt <= at)?.concurrency ?? '-'));
const lifecycle = [];
for (const [name, { events }] of objects) {
  for (const e of events) lifecycle.push({ object: name, type: e.type, atS: e.at, clients: stepAt(e.at), afterStopS: e.at >= stoppedAt ? round(e.at - stoppedAt, 2) : null });
}
lifecycle.sort((a, b) => a.atS - b.atS);
const closes = lifecycle.filter((e) => e.type !== 'opened' && e.afterStopS !== null);
const finalOpen = (await mongo.connections()).current - baseline;
const perObject = Object.fromEntries([...objects].map(([name, { host, events }]) => [name, { ...host.stats().connection, events }]));

console.log(`\nPer step (${opt.step}s each):\n`);
console.log(
  table(
    stepRows.map((r) => ({ ...r, served: Object.entries(r.servedBy).map(([k, v]) => `${k.replace('pool-', '')}:${Math.round((100 * v) / r.responses)}%`).join(' ') })),
    [
      { key: 'concurrency', label: 'clients' },
      { key: 'rps', label: 'ok/s' },
      { key: 'awakeMax', label: 'awake (max)' },
      { key: 'overflowPct', label: 'overflow %' },
      { key: 'busyPct', label: '503 %' },
      { key: 'p50', label: 'p50 ms' },
      { key: 'p95', label: 'p95 ms' },
      { key: 'openMax', label: 'open conns (max)' },
      { key: 'served', label: 'served by object', align: 'left' },
    ]
  )
);
console.log('\nAfter the load stopped:\n');
console.log(
  table(timeline, [
    { key: 'afterStopS', label: 's after stop' },
    { key: 'awake', label: 'awake' },
    { key: 'awakeObjects', label: 'objects with an open client', align: 'left' },
    { key: 'openConnections', label: 'open conns' },
  ])
);
console.log('\nObject lifecycle (seconds since the first step; clients = the step running at the time):\n');
console.log(
  table(lifecycle, [
    { key: 'object', label: 'object', align: 'left' },
    { key: 'type', label: 'event', align: 'left' },
    { key: 'atS', label: 'at s' },
    { key: 'clients', label: 'clients' },
  ])
);
console.log(`open connections above baseline at the end: ${finalOpen}`);

for (const { host } of objects.values()) await host.close();
await waitForConnections(mongo, baseline, 5000);
await mongo.stop();

const file = writeResult(
  'overflow',
  {
    benchmark: 'overflow',
    environment: env,
    parameters: {
      steps: opt.steps,
      stepSeconds: opt.step,
      afterSeconds: opt.after,
      pool: { size: config.size, maxInFlight: config.maxInFlight, maxAttempts: config.maxAttempts, busyRatio: config.busyRatio, hintTtlMs: config.hintTtlMs, idleMs: config.idleMs },
      clientOptions: edgeClientOptions({ appName: 'bench-pool-N', maxPoolSize: opt['max-pool-size'] }),
      handler: `findOne by _id + ${opt['latency-ms']} ms delay`,
      seededDocs: opt.docs,
      loop: 'closed loop per step; a final 503 waits Retry-After (1 s); errors wait 10 ms',
      simulation: 'one process; one router (one Worker isolate); each object has its own pool host and MongoClient',
    },
    baselineConnections: baseline,
    steps: stepRows,
    lifecycle,
    afterStop: { stoppedAtS: stoppedAt, timeline, closes, openConnectionsAtEnd: finalOpen },
    objects: perObject,
  },
  opt.out
);
console.log(`\nwrote ${file}`);

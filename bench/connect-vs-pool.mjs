#!/usr/bin/env node
// Connect per request vs one shared client vs createPoolHost, against a real MongoDB.
//
//   A  connect-per-request   new MongoClient(uri) → connect → query → respond (close runs after the
//                            response, like ctx.waitUntil(client.close()) in a Worker)
//   B  shared-client         one MongoClient (driver defaults, maxPoolSize 100), no admission control
//   C  pool-host             createPoolHost + edgeClientOptions() (maxPoolSize 8), host.serve() with a
//                            real Request, admission at maxInFlight (default 64, a refusal is a 503)
//
// Mode A runs for a shorter window (--duration-a, default 3 s): it opens two sockets per request, and
// closed sockets hold their local port in TIME_WAIT for 30 s on macOS, so a longer run exhausts the
// 16,384 ephemeral ports (EADDRNOTAVAIL). Each mode A case waits until fewer than 1,000 sockets are
// in TIME_WAIT before it starts.
//
// Each case is a closed loop: `concurrency` virtual clients send one request, read the whole
// response, and send the next. Latency is measured with process.hrtime.bigint() from building the
// Request to reading the last byte of the response. Requests that complete during the warm-up are
// not counted. A client whose request is refused (503 + x-edge-pool-busy) waits for Retry-After
// (1 s) before its next request, as a well-behaved caller does; a client whose request fails waits
// 10 ms so a failing case cannot spin the event loop.
//
// Run: node bench/connect-vs-pool.mjs [--duration 10] [--warmup 2] [--concurrency 1,16,64,256]
//        [--ops find,insert] [--modes A,B,C] [--max-inflight 64] [--docs 10000] [--out file.json]

import { randomInt } from 'node:crypto';
import { createPoolHost, edgeClientOptions } from '../dist/index.js';
import { environment, flags, msSince, percentiles, printHelp, round, sampleConnections, sleep, startMongo, stubLocationLookup, table, timeWaitSockets, waitForConnections, waitForTimeWait, writeResult } from './lib.mjs';

const { values: opt, help } = flags({
  duration: { type: 'number', default: 10 },
  warmup: { type: 'number', default: 2 },
  'duration-a': { type: 'number', default: 3 },
  'warmup-a': { type: 'number', default: 0.5 },
  concurrency: { type: 'list', default: [1, 16, 64, 256] },
  ops: { type: 'string', default: 'find,insert' },
  modes: { type: 'string', default: 'A,B,C' },
  'max-inflight': { type: 'number', default: 64 },
  docs: { type: 'number', default: 10_000 },
  out: { type: 'string' },
});
if (help) printHelp(`
node bench/connect-vs-pool.mjs [options]

  --duration <s>        measured seconds per case (default 10)
  --warmup <s>          unmeasured seconds before each case (default 2)
  --duration-a <s>      measured seconds for mode A, at most --duration (default 3)
  --warmup-a <s>        warm-up for mode A (default 0.5); see "Ports" below
  --concurrency <list>  virtual clients per case (default 1,16,64,256)
  --ops <list>          find,insert (default both)
  --modes <list>        A,B,C (default all)
  --max-inflight <n>    createPoolHost maxInFlight for mode C (default 64)
  --docs <n>            documents seeded for findOne (default 10000)
  --out <file>          result JSON path (default bench/results/connect-vs-pool-<time>.json)

Ports: mode A opens two sockets per request (monitoring + operation) and closes them, and each closed
socket keeps its local port in TIME_WAIT for 30 s on macOS. A few seconds of A at full speed uses
most of the 16,384 ephemeral ports, so A runs for a shorter window and each A case starts only once
fewer than 1,000 sockets are in TIME_WAIT.
`);

const MODES = {
  A: 'connect-per-request',
  B: 'shared-client',
  C: 'pool-host',
};
const modes = opt.modes.split(',').map((m) => m.trim().toUpperCase()).filter((m) => MODES[m]);
const ops = opt.ops.split(',').map((o) => o.trim()).filter((o) => o === 'find' || o === 'insert');
const windowFor = (mode) =>
  mode === 'A' ? { durationS: Math.min(opt['duration-a'], opt.duration), warmupS: Math.min(opt['warmup-a'], opt.warmup) } : { durationS: opt.duration, warmupS: opt.warmup };

stubLocationLookup();
const mongo = await startMongo();
const { MongoClient, uri } = mongo;

// Seed: `docs` small documents with integer _id, the shape of a typical API read.
{
  const items = mongo.observer.db('bench').collection('items');
  await items.deleteMany({});
  const batch = [];
  for (let i = 0; i < opt.docs; i += 1) batch.push({ _id: i, name: `item-${i}`, price: i % 1000, tags: ['a', 'b', 'c'], createdAt: new Date(1_700_000_000_000 + i * 1000) });
  for (let i = 0; i < batch.length; i += 1000) await items.insertMany(batch.slice(i, i + 1000));
  await mongo.observer.db('bench').collection('writes').deleteMany({});
}

/** The application handler, identical in every mode: one query, a JSON Response. */
function handlerFor(op) {
  if (op === 'find') {
    return async (client) => {
      const doc = await client.db('bench').collection('items').findOne({ _id: randomInt(opt.docs) });
      return Response.json(doc);
    };
  }
  return async (client) => {
    const result = await client.db('bench').collection('writes').insertOne({ at: new Date(), n: randomInt(1e9) });
    return Response.json({ ok: result.acknowledged }, { status: 201 });
  };
}

/** Builds { call(request) → Response, teardown() } for a mode. */
async function setup(mode, op) {
  const handler = handlerFor(op);
  if (mode === 'A') {
    const closing = new Set();
    return {
      async call() {
        const client = new MongoClient(uri);
        try {
          await client.connect();
          return await handler(client);
        } finally {
          const done = client.close().catch(() => {});
          closing.add(done);
          done.finally(() => closing.delete(done));
        }
      },
      teardown: async () => {
        await Promise.all(closing);
      },
    };
  }
  if (mode === 'B') {
    const client = new MongoClient(uri);
    await client.connect();
    return { call: () => handler(client), teardown: () => client.close() };
  }
  const host = createPoolHost({
    open: async () => {
      const client = new MongoClient(uri, edgeClientOptions({ appName: 'bench-pool-host' }));
      await client.connect();
      return client;
    },
    close: (client) => client.close(),
    maxInFlight: opt['max-inflight'],
    idleMs: 60_000,
  });
  return { call: (request) => host.serve(request, handler), teardown: () => host.close(), stats: () => host.stats() };
}

async function runCase(mode, op, concurrency) {
  const { durationS, warmupS } = windowFor(mode);
  const durationMs = durationS * 1000;
  const warmupMs = warmupS * 1000;
  // Every insert case starts with an empty collection, so later cases do not write into a bigger one.
  if (op === 'insert') await mongo.observer.db('bench').collection('writes').drop().catch(() => {});
  // Only mode A needs free ports; B and C run while A's TIME_WAIT sockets expire.
  const timeWaitBefore = mode === 'A' ? await waitForTimeWait(1000) : timeWaitSockets();
  const baseline = await waitForConnections(mongo, (await mongo.connections()).current);
  const created0 = (await mongo.connections()).totalCreated;
  const sampler = sampleConnections(mongo, 100);
  let target;
  try {
    target = await setup(mode, op);
  } catch (error) {
    await sampler.stop();
    return { mode, modeName: MODES[mode], op, concurrency, setupError: String(error?.message ?? error), latencyMs: percentiles([]), connections: {} };
  }

  const latencies = [];
  const refusalLatencies = [];
  let ok = 0;
  let refused = 0;
  let errors = 0;
  let badStatus = 0;
  const errorSamples = new Map();
  let created1 = null;

  const begin = Date.now();
  const measureFrom = begin + warmupMs;
  const measureUntil = measureFrom + durationMs;
  const measureMark = (async () => {
    await sleep(Math.max(0, measureFrom - Date.now()));
    created1 = (await mongo.connections()).totalCreated;
  })();

  const method = op === 'find' ? 'GET' : 'POST';
  async function client() {
    while (Date.now() < measureUntil) {
      const start = process.hrtime.bigint();
      let wait = 0;
      let kind = 'ok';
      try {
        const request = new Request(`https://bench.internal/${op}`, { method, body: method === 'POST' ? '{}' : undefined });
        const response = await target.call(request);
        await response.arrayBuffer();
        if (response.status === 503 && response.headers.get('x-edge-pool-busy') === '1') {
          kind = 'refused';
          wait = Number(response.headers.get('retry-after') ?? 1) * 1000;
        } else if (response.status >= 400) {
          kind = 'bad-status';
          wait = 10;
        }
      } catch (error) {
        kind = 'error';
        wait = 10;
        const key = `${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 120)}`;
        errorSamples.set(key, (errorSamples.get(key) ?? 0) + 1);
      }
      const ms = msSince(start);
      const now = Date.now();
      if (now >= measureFrom && now <= measureUntil) {
        if (kind === 'ok') {
          ok += 1;
          latencies.push(ms);
        } else if (kind === 'refused') {
          refused += 1;
          refusalLatencies.push(ms);
        } else if (kind === 'bad-status') badStatus += 1;
        else errors += 1;
      }
      if (wait) await sleep(Math.min(wait, Math.max(0, measureUntil - Date.now())));
    }
  }

  await Promise.all(Array.from({ length: concurrency }, client));
  await measureMark;
  const created2 = (await mongo.connections()).totalCreated;
  const hostStats = target.stats?.();
  const timeWaitAfter = timeWaitSockets();
  await target.teardown();
  const peak = await sampler.stop();
  await waitForConnections(mongo, baseline);

  const lat = percentiles(latencies);
  return {
    mode,
    modeName: MODES[mode],
    op,
    concurrency,
    measuredSeconds: durationS,
    warmupSeconds: warmupS,
    requestsOk: ok,
    rps: Math.round(ok / durationS),
    latencyMs: lat,
    refused,
    refusalLatencyMs: refused ? percentiles(refusalLatencies) : null,
    errors: errors + badStatus,
    errorSamples: Object.fromEntries(errorSamples),
    connections: {
      baselineOpen: baseline,
      createdTotal: created2 - created0,
      createdWhileMeasured: created1 === null ? null : created2 - created1,
      createdPerOkRequest: ok && created1 !== null ? round((created2 - created1) / ok, 2) : null,
      peakOpen: peak,
      peakOpenAboveBaseline: peak - baseline,
      timeWaitBefore,
      timeWaitAfter,
    },
    host: hostStats ?? null,
  };
}

const env = environment(mongo.info);
const cases = [];
console.log(`MongoDB ${mongo.info.mongodbServer} (${mongo.info.storageEngine}), driver ${mongo.info.mongodbDriver}, Node ${env.node}, ${env.cpuModel} × ${env.cpuCount}`);
console.log(`${opt.duration}s measured + ${opt.warmup}s warm-up per case (mode A: ${windowFor('A').durationS}s + ${windowFor('A').warmupS}s); modes ${modes.join(',')}; ops ${ops.join(',')}; concurrency ${opt.concurrency.join(',')}\n`);

try {
  for (const op of ops) {
    for (const concurrency of opt.concurrency) {
      for (const mode of modes) {
        const result = await runCase(mode, op, concurrency);
        cases.push(result);
        if (result.setupError) {
          console.log(`${mode} ${MODES[mode].padEnd(19)} ${op.padEnd(6)} c=${String(concurrency).padEnd(3)}  setup failed: ${result.setupError}`);
          continue;
        }
        console.log(
          `${mode} ${MODES[mode].padEnd(19)} ${op.padEnd(6)} c=${String(concurrency).padEnd(3)}  ${String(result.rps).padStart(8)} req/s  p50 ${result.latencyMs.p50} ms  p99 ${result.latencyMs.p99} ms  refused ${result.refused}  errors ${result.errors}  new conns ${result.connections.createdTotal}  peak open +${result.connections.peakOpenAboveBaseline}`
        );
      }
    }
  }
} finally {
  await mongo.stop();
}

const rows = cases.filter((c) => !c.setupError).map((c) => ({
  mode: `${c.mode} ${c.modeName}`,
  op: c.op,
  c: c.concurrency,
  rps: c.rps,
  p50: c.latencyMs.p50,
  p95: c.latencyMs.p95,
  p99: c.latencyMs.p99,
  refused: c.refused,
  errors: c.errors,
  created: c.connections.createdTotal,
  perReq: c.connections.createdPerOkRequest,
  peak: c.connections.peakOpenAboveBaseline,
}));
const COLUMNS = [
  { key: 'mode', label: 'mode', align: 'left' },
  { key: 'op', label: 'op', align: 'left' },
  { key: 'c', label: 'conc' },
  { key: 'rps', label: 'req/s' },
  { key: 'p50', label: 'p50 ms' },
  { key: 'p95', label: 'p95 ms' },
  { key: 'p99', label: 'p99 ms' },
  { key: 'refused', label: 'refused' },
  { key: 'errors', label: 'errors' },
  { key: 'created', label: 'conns created' },
  { key: 'perReq', label: 'conns/req' },
  { key: 'peak', label: 'peak open' },
];
console.log(`\n${table(rows, COLUMNS)}`);
console.log('\nconns created: serverStatus totalCreated delta for the whole case, warm-up included.');
console.log('conns/req: connections created while measuring ÷ successful requests. peak open: above the idle baseline.');

const file = writeResult(
  'connect-vs-pool',
  {
    benchmark: 'connect-vs-pool',
    environment: env,
    parameters: {
      durationSeconds: opt.duration,
      warmupSeconds: opt.warmup,
      modeA: { durationSeconds: windowFor('A').durationS, warmupSeconds: windowFor('A').warmupS, why: 'closed sockets hold ephemeral ports in TIME_WAIT; a longer run exhausts them' },
      concurrency: opt.concurrency,
      ops,
      modes: modes.map((m) => `${m} ${MODES[m]}`),
      maxInFlight: opt['max-inflight'],
      seededDocs: opt.docs,
      clientOptions: {
        A: 'new MongoClient(uri) with driver defaults, per request',
        B: 'new MongoClient(uri) with driver defaults, shared',
        C: edgeClientOptions({ appName: 'bench-pool-host' }),
      },
      loop: 'closed loop; refused requests wait Retry-After (1 s); failed requests wait 10 ms',
    },
    cases,
  },
  opt.out
);
console.log(`\nwrote ${file}`);

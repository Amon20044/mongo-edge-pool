// Load generator thread: several virtual Worker isolates (each its own mongoEdge client, router
// state and colo), open-loop arrivals, end-to-end latency including the user's last mile.
import { parentPort, workerData } from 'node:worker_threads';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { BSON } from 'mongodb';
import { mongoEdge } from '../../dist/db/index.js';
import { readPoolConfig } from '../../dist/index.js';
import { makeCaller, namespace, sampler } from './cf.mjs';

const { g, isolates, uri, env, edge, counters, overload, regions, dbName } = workerData;

parentPort.on('message', async (msg) => {
  if (msg.outbound) return setup(msg.outbound);
  if (msg.run) parentPort.postMessage({ result: await run(msg.run) });
});

let clients = [];
function setup(outbound) {
  const targets = new Map(outbound.map(([n, k, port]) => [n, { port, k }]));
  const tally = { overloadedQueued: 0 };
  const call = makeCaller(targets, counters, overload, tally);
  clients = isolates.map((colo) => {
    const ns = namespace(call, sampler(regions[colo]));
    const client = mongoEdge({ pool: ns, uri, ...readPoolConfig(env), ...edge, instrument: true, bson: BSON, location: 'apac', waitUntil: (p) => void Promise.resolve(p).catch(() => undefined) });
    return { colo, client, db: client.db(dbName) };
  });
  parentPort.postMessage({ ready: g });
}

const traceTotals = () => {
  const t = { offered: 0, calls: 0, waitAttempts: 0, spillAttempts: 0, attempts: 0, overloaded: 0, refused: 0 };
  for (const c of clients) {
    const tr = c.client.stats().trace;
    if (!tr) continue;
    t.offered += tr.offered ?? 0; t.calls += tr.calls; t.waitAttempts += tr.waitAttempts; t.spillAttempts += tr.spillAttempts;
    t.attempts += Object.values(tr.sentTo ?? {}).reduce((a, b) => a + b, 0);
    t.overloaded += Object.values(tr.overloadedAt ?? {}).reduce((a, b) => a + b, 0);
    t.refused += Object.values(tr.refusedBy ?? {}).reduce((a, b) => a + b, 0);
  }
  return t;
};

async function run({ rate, sec, writeFrac, ids, slo }) {
  const before = traceTotals();
  const cpu0 = process.threadCpuUsage();
  const lat = { all: [], byColo: {} };
  const out = { sent: 0, ok: 0, okInSlo: 0, busy: 0, timeout: 0, other: 0, errors: {} };
  const loop = monitorEventLoopDelay({ resolution: 5 });
  loop.enable();
  const inflight = new Set();
  const start = performance.now();
  let n = 0;
  const one = async (i) => {
    const iso = clients[i % clients.length];
    const userMs = regions[iso.colo].userMs;
    const t0 = performance.now();
    try {
      if (Math.random() < writeFrac) await iso.db.collection('events').insertOne({ g, i, at: new Date(), v: 'y'.repeat(128) });
      else await iso.db.collection('items').findOne({ _id: Math.floor(Math.random() * ids) });
      const ms = performance.now() - t0 + userMs;
      out.ok++; if (ms <= slo) out.okInSlo++;
      lat.all.push(ms); (lat.byColo[iso.colo] ??= []).push(ms);
    } catch (e) {
      const name = e?.name ?? 'Error';
      if (name === 'MongoEdgeBusyError') out.busy++;
      else if (name === 'MongoEdgeTimeoutError') out.timeout++;
      else out.other++;
      const key = `${name}: ${String(e?.message ?? e).slice(0, 90)}`;
      out.errors[key] = (out.errors[key] ?? 0) + 1;
    }
  };
  await new Promise((resolve) => {
    const tick = () => {
      const elapsed = performance.now() - start;
      const due = Math.min(Math.floor((elapsed / 1000) * rate), Math.floor(sec * rate));
      while (n < due) { const p = one(n++); inflight.add(p); p.finally(() => inflight.delete(p)); out.sent++; }
      if (elapsed >= sec * 1000) return resolve();
      setTimeout(tick, 2);
    };
    tick();
  });
  await Promise.all(inflight);
  const after = traceTotals();
  loop.disable();
  const cpu = process.threadCpuUsage(cpu0);
  return { g, cpuMs: (cpu.user + cpu.system) / 1000, out, lat, trace: Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - before[k]])), drift: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 } };
}

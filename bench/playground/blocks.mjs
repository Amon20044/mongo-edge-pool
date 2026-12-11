#!/usr/bin/env node
// E-B1: how should one object hold a physical socket ceiling that changes? Three strategies, the same
// demand schedule, the same real cluster (m0.mjs), nothing else of MEP in the way.
//
//   fixed   one MongoClient, maxPoolSize = the largest ceiling ever needed; a semaphore holds the target
//           (the physical ceiling never moves, so the reservation is always the maximum)
//   swap    one MongoClient with maxPoolSize = the current target; a resize opens a new client and
//           drains the old one (both counted until the old one has closed)
//   blocks  geometric blocks 4,4,8,16,32…: grow adds the next block, shrink drains the newest
//
// Every strategy gets the same target concurrency per phase (a step function), so only the socket
// mechanism differs. Reported per strategy: ops/s, handshakes (connectionCreated), peak physical
// sockets incl. monitoring (CMAP + 1 poll monitor per client per node), reserved vs in use
// (fragmentation), SDAM heartbeats, process CPU.
//
//   node bench/playground/blocks.mjs --strategies fixed,swap,blocks --reps 3 --phase-sec 10 --phases 8,64,16,48,4
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { execSync } from 'node:child_process';
import { MongoClient } from 'mongodb';

const { values: o } = parseArgs({ options: {
  strategies: { type: 'string', default: 'fixed,swap,blocks' }, reps: { type: 'string', default: '3' },
  'phase-sec': { type: 'string', default: '10' }, phases: { type: 'string', default: '8,64,16,48,4' }, max: { type: 'string', default: '64' },
} });
const uri = JSON.parse(readFileSync(new URL('./.data/m0.json', import.meta.url))).uri;
const NODES = 3, phases = o.phases.split(',').map(Number), MAX = Number(o.max), phaseMs = Number(o['phase-sec']) * 1000;

function instrumented(maxPoolSize, m) {
  const c = new MongoClient(uri, { maxPoolSize, minPoolSize: 0, maxConnecting: Math.min(2, maxPoolSize), maxIdleTimeMS: 20_000, serverMonitoringMode: 'poll', waitQueueTimeoutMS: 30_000 });
  let open = 0;
  c.on('connectionCreated', () => { m.handshakes++; open++; m.physNow++; m.peakPhys = Math.max(m.peakPhys, m.physNow + m.monitors); });
  c.on('connectionClosed', () => { open--; m.physNow--; });
  c.on('serverHeartbeatSucceeded', () => m.heartbeats++);
  c.openCount = () => open;
  return c;
}

/** A counting semaphore: target can move; waiters FIFO. O(1). */
function semaphore() {
  let limit = 0, used = 0; const q = [];
  const pump = () => { while (used < limit && q.length) { used++; q.shift()(); } };
  return { set(n) { limit = n; pump(); }, acquire: () => new Promise((r) => { q.push(r); pump(); }), release() { used--; pump(); }, get used() { return used; } };
}

const strategies = {
  async fixed(m) {
    const c = instrumented(MAX, m); m.monitors += NODES; await c.connect();
    return { reserved: () => MAX + NODES, pick: () => c, resize() {}, close: () => c.close() };
  },
  async swap(m) {
    let cur = null, size = 0; const draining = new Set(), inflight = new Map();
    const open = async (n) => { const c = instrumented(n, m); m.monitors += NODES; await c.connect(); inflight.set(c, 0); return c; };
    cur = await open((size = phases[0]));
    return {
      reserved: () => size + NODES + [...draining].reduce((s, c) => s + c.size + NODES, 0),
      pick: () => cur,
      track(c, d) { inflight.set(c, inflight.get(c) + d); if (d < 0 && draining.has(c) && inflight.get(c) === 0) { draining.delete(c); c.close().then(() => { m.monitors -= NODES; }); } },
      async resize(n) {
        if (n === size) return;
        const old = cur; old.size = size; draining.add(old);
        cur = await open((size = n));
        if (inflight.get(old) === 0) { draining.delete(old); await old.close(); m.monitors -= NODES; }
      },
      close: async () => { await cur.close(); for (const c of draining) await c.close(); },
    };
  },
  async blocks(m) {
    const sizes = []; for (let s = 4, total = 0; total < MAX; ) { sizes.push(s); total += s; if (sizes.length > 1) s *= 2; }
    const live = []; // { c, k, used, draining }
    const add = async (k) => { const c = instrumented(k, m); m.monitors += NODES; await c.connect(); live.push({ c, k, used: 0, draining: false }); };
    const capacity = () => live.filter((b) => !b.draining).reduce((s, b) => s + b.k, 0);
    const resize = async (n) => {
      while (capacity() < n && live.length < sizes.length) await add(sizes[live.length]);
      for (let i = live.length - 1; i > 0; i--) { const b = live[i]; if (!b.draining && capacity() - b.k >= n) b.draining = true; else break; }
      for (const b of [...live]) if (b.draining && b.used === 0) { live.splice(live.indexOf(b), 1); await b.c.close(); m.monitors -= NODES; }
    };
    await resize(phases[0]);
    return {
      reserved: () => live.reduce((s, b) => s + b.k + NODES, 0),
      pick() { const b = live.find((x) => !x.draining && x.used < x.k) ?? live.find((x) => !x.draining); b.used++; return b; },
      track(b, d) { if (d < 0) { b.used--; if (b.draining && b.used === 0) { live.splice(live.indexOf(b), 1); b.c.close().then(() => { m.monitors -= NODES; }); } } },
      resize, close: async () => { for (const b of live) await b.c.close(); },
    };
  },
};

async function runOne(name) {
  const m = { handshakes: 0, heartbeats: 0, physNow: 0, monitors: 0, peakPhys: 0, ops: 0, errors: 0, reservedSum: 0, usedSum: 0, samples: 0 };
  const cpu0 = process.cpuUsage(); const t0 = performance.now();
  const s = await strategies[name](m); const sem = semaphore();
  let stop = false; const perPhase = [];
  const worker = async () => {
    while (!stop) {
      await sem.acquire();
      if (stop) { sem.release(); break; }
      const handle = s.pick(); const c = handle.c ?? handle; s.track?.(handle, +1);
      try { await c.db('mep_playground').collection('items').findOne({ _id: Math.floor(Math.random() * 5000) }); m.ops++; } catch { m.errors++; }
      s.track?.(handle, -1); sem.release();
    }
  };
  const workers = Array.from({ length: MAX }, worker);
  const sampler = setInterval(() => { m.reservedSum += s.reserved(); m.usedSum += sem.used; m.samples++; }, 100);
  for (const target of phases) {
    await s.resize(target); sem.set(target);
    const ops0 = m.ops; await new Promise((r) => setTimeout(r, phaseMs)); perPhase.push(Math.round(((m.ops - ops0) * 1000) / phaseMs));
  }
  stop = true; sem.set(MAX); await Promise.all(workers); clearInterval(sampler);
  const cpu = process.cpuUsage(cpu0); await s.close();
  return { strategy: name, opsPerSecByPhase: perPhase, totalOps: m.ops, errors: m.errors, handshakes: m.handshakes, peakPhysical: m.peakPhys, heartbeats: m.heartbeats, meanReserved: m.reservedSum / m.samples, meanInUse: m.usedSum / m.samples, cpuMsPerKOp: ((cpu.user + cpu.system) / 1000 / Math.max(1, m.ops)) * 1000, wallSec: (performance.now() - t0) / 1000 };
}

const out = [];
const names = o.strategies.split(',');
for (let r = 1; r <= Number(o.reps); r++) {
  const order = r % 2 ? names : [...names].reverse(); // alternate order across repetitions
  for (const name of order) {
    const res = { rep: r, ...(await runOne(name)) }; out.push(res);
    console.log(`${name.padEnd(7)} r${r}: ops/s by phase ${res.opsPerSecByPhase.join('/')} | handshakes ${res.handshakes} | peak physical ${res.peakPhysical} | reserved mean ${res.meanReserved.toFixed(0)} vs in use ${res.meanInUse.toFixed(0)} | heartbeats ${res.heartbeats} | CPU ${res.cpuMsPerKOp.toFixed(1)} ms/1k ops | errors ${res.errors}`);
  }
}
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });
const commit = execSync('git rev-parse --short HEAD').toString().trim();
writeFileSync(new URL(`./results/eb1-${commit}-${Date.now().toString(36)}.json`, import.meta.url), JSON.stringify({ commit, phases, max: MAX, phaseSec: Number(o['phase-sec']), out }, null, 1));

#!/usr/bin/env node
// Capacity and queue calculator for MEP: how many requests a deployment can take, how long they
// queue, how many are refused, and how many finish within the SLO. A MODEL (M/M/c, Erlang C), not a
// measurement: use it to size, then confirm with bench/playground or real runs.
//
// Model: c sockets (servers), Poisson arrivals at λ/s, exponential service with mean S (ms; DB time
// plus the MEP→MongoDB round trip). A request waits for a socket at most queueMs, then is refused.
// The first limit reached wins: sockets (c/S), CPU (cores × 1e6 / cpuUs × maxUtil), or the Cloudflare
// per-object soft limit (objects × objectRps) on the DO topology.
//
//   node bench/capacity.mjs --sockets 450 --service-ms 204 --rates 1000,1500,2000,2500,3000 --queue-ms 200 --slo-ms 500 --rtt-ms 60
//   node bench/capacity.mjs --topology vps --cores 8 --cpu-us 300 --sockets 2000 --service-ms 5 --rates 20000,50000,100000
//   node bench/capacity.mjs --sockets-for 2000 --service-ms 204 --queue-ms 200 --refuse-target 0.001
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';

const { values: o } = parseArgs({
  options: {
    topology: { type: 'string', default: 'do' }, // do | vps
    sockets: { type: 'string', default: '450' },
    'service-ms': { type: 'string', default: '204' },
    rates: { type: 'string', default: '500,1000,1500,2000,2500,3000' },
    'queue-ms': { type: 'string', default: '200' },
    'slo-ms': { type: 'string', default: '500' },
    'rtt-ms': { type: 'string', default: '0' }, // caller ↔ MEP round trip, added to latency
    cores: { type: 'string', default: '0' }, // vps: cores for MEP; 0 = ignore CPU
    'cpu-us': { type: 'string', default: '0' }, // MEP CPU per request (measure it: playground object loop)
    'max-util': { type: 'string', default: '0.7' }, // CPU utilization target (headroom for GC, TLS, spikes)
    objects: { type: 'string', default: '8' }, // do: pool objects
    'object-rps': { type: 'string', default: '800' }, // do: per-object routing target (CF soft limit ~1000)
    'sockets-for': { type: 'string', default: '' }, // solve: smallest c for this λ
    'refuse-target': { type: 'string', default: '0.001' },
    // Discrete-event simulation (exact for this queue at any load, including ρ ≥ 1):
    sim: { type: 'string', default: '1' },
    'service-dist': { type: 'string', default: '' }, // exp:<ms> | det:<ms> | mix:<p>:<ms>,<p>:<ms>… | <file.json> (array of ms); default exp:<service-ms>
    'sim-sec': { type: 'string', default: '60' },
    seed: { type: 'string', default: '1' },
  },
});
const n = (k) => Number(o[k]);

/** Erlang C: probability an arrival waits, for c servers and offered load a = λS (Erlangs). O(c). */
function erlangC(c, a) {
  if (a >= c) return 1;
  let b = 1; // Erlang B by recursion (no factorials, no overflow)
  for (let k = 1; k <= c; k++) b = (a * b) / (k + a * b);
  return (c * b) / (c - a * (1 - b));
}

/** Deterministic PRNG (mulberry32), so simulations are reproducible. */
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

/** Service-time sampler from --service-dist. Empirical files are sampled with replacement. */
function serviceSampler(spec, S, rand) {
  if (!spec || spec.startsWith('exp:')) { const m = spec ? Number(spec.slice(4)) : S; return () => -m * Math.log(1 - rand()); }
  if (spec.startsWith('det:')) { const m = Number(spec.slice(4)); return () => m; }
  if (spec.startsWith('mix:')) {
    const parts = spec.slice(4).split(',').map((x) => x.split(':').map(Number));
    return () => { let u = rand(); for (const [p, ms] of parts) { if ((u -= p) <= 0) return ms; } return parts.at(-1)[1]; };
  }
  const data = JSON.parse(readFileSync(spec, 'utf8'));
  return () => data[Math.floor(rand() * data.length)];
}

/** Binary min-heap of numbers. push/pop O(log n). */
class MinHeap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  peek() { return this.a[0]; }
  push(x) { const a = this.a; a.push(x); let i = a.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (a[p] <= a[i]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; } }
  pop() { const a = this.a, top = a[0], last = a.pop(); if (a.length) { a[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < a.length && a[l] < a[m]) m = l; if (r < a.length && a[r] < a[m]) m = r; if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m; } } return top; }
}

/**
 * FIFO c-server queue with a hard queue-time bound: an arrival starts at max(its arrival, the
 * earliest free server); if that start is more than queueMs after arrival it is refused and takes no
 * server (refused calls never ran). Exact for this discipline at any utilization. O(N log c).
 */
function simulate(lambda, c, S) {
  const rand = rng(Number(o.seed)), svc = serviceSampler(o['service-dist'], S, rand);
  const horizon = n('sim-sec') * 1000, q = n('queue-ms'), slo = n('slo-ms') - n('rtt-ms');
  const free = new MinHeap(); for (let i = 0; i < c; i++) free.push(0);
  let t = 0, arrivals = 0, served = 0, refused = 0, inSlo = 0, waitSum = 0; const lat = [];
  const warm = horizon * 0.1; // drop the first 10 % (empty start)
  while ((t += (-1000 / lambda) * Math.log(1 - rand())) < horizon) {
    const start = Math.max(t, free.peek()), wait = start - t, counted = t >= warm;
    if (counted) arrivals++;
    if (wait > q) { if (counted) refused++; continue; }
    const s = svc(); free.pop(); free.push(start + s);
    if (counted) { served++; waitSum += wait; const total = wait + s; if (total <= slo) inSlo++; if (lat.length < 200_000) lat.push(total + n('rtt-ms')); }
  }
  lat.sort((x, y) => x - y);
  const span = (horizon - warm) / 1000, pct = (p) => lat[Math.min(lat.length - 1, Math.floor(p * lat.length))] ?? null;
  return { served: served / span, refused: refused / Math.max(1, arrivals), inSloPerSec: inSlo / span, inSloShare: inSlo / Math.max(1, arrivals), meanWaitMs: waitSum / Math.max(1, served), p50: pct(0.5), p99: pct(0.99) };
}

function model(lambda, c, S) {
  const mu = 1000 / S; // per socket, per second
  const a = lambda / mu;
  const rho = a / c;
  const q = n('queue-ms') / 1000, slo = (n('slo-ms') - n('rtt-ms')) / 1000;
  if (rho >= 1) return { rho, pWait: null, meanWaitMs: null, refused: null, served: null, goodputShare: null }; // Erlang C has no steady state for ρ ≥ 1: use the simulation
  const C = erlangC(c, a);
  const decay = c * mu - lambda; // P(W > t) = C·e^(−(cμ−λ)t)
  const refused = C * Math.exp(-decay * q);
  const meanWaitMs = (C / decay) * 1000;
  // Within SLO: waited ≤ min(queueMs, slo − service) and service ≤ the rest; approximate service by its mean.
  const room = Math.max(0, Math.min(q, slo - S / 1000));
  const okInSlo = 1 - C * Math.exp(-decay * room);
  return { rho, pWait: C, meanWaitMs, refused, served: lambda * (1 - refused), goodputShare: slo * 1000 >= S ? okInSlo : 0 };
}

const c = n('sockets'), S = n('service-ms');
if (o['sockets-for']) {
  const lambda = n('sockets-for');
  let lo = Math.ceil((lambda * S) / 1000) + 1;
  while (model(lambda, lo, S).refused > n('refuse-target')) lo++;
  console.log(`λ ${lambda}/s, S ${S} ms, queueMs ${o['queue-ms']}: needs ${lo} sockets (offered load ${((lambda * S) / 1000).toFixed(1)} Erlangs) for refusals ≤ ${n('refuse-target') * 100}%`);
  process.exit(0);
}
const cpuCap = n('cores') > 0 && n('cpu-us') > 0 ? (n('cores') * 1e6 * n('max-util')) / n('cpu-us') : Infinity;
const objCap = o.topology === 'do' ? n('objects') * n('object-rps') : Infinity;
const sockCap = (c * 1000) / S;
console.log(`model ${o.topology}: ${c} sockets × S ${S} ms → socket ceiling ${sockCap.toFixed(0)}/s | CPU ceiling ${cpuCap === Infinity ? '—' : cpuCap.toFixed(0) + '/s'} | object ceiling ${objCap === Infinity ? '—' : objCap + '/s'} | queueMs ${o['queue-ms']} SLO ${o['slo-ms']} ms (caller RTT ${o['rtt-ms']} ms)`);
console.log(`service ${o['service-dist'] || 'exp:' + S} | Erlang C columns valid only for ρ < 1; sim columns: discrete-event, ${o['sim-sec']} s, seed ${o.seed}`);
console.log('offered/s  bound    ρ      | ErlangC P(wait) refused   | sim served/s refused   in-SLO/s  in-SLO%  p50   p99');
for (const lambda of o.rates.split(',').map(Number)) {
  const limit = Math.min(cpuCap, objCap);
  const bound = limit < sockCap && lambda > limit ? (cpuCap <= objCap ? 'cpu' : 'objects') : 'sockets';
  let m = model(lambda, c, S);
  if (lambda > limit && limit < sockCap) m = { ...m, served: limit, refused: 1 - limit / lambda };
  const f = (x, d = 1) => (x === null || x === undefined ? '—' : x.toFixed(d));
  const sim = o.sim === '1' ? simulate(Math.min(lambda, Math.min(cpuCap, objCap) === Infinity ? lambda : lambda), c, S) : null;
  const capNote = lambda > limit && limit < sockCap ? ` (MEP ${bound} cap ${limit.toFixed(0)}/s applies first)` : '';
  console.log(`${String(lambda).padEnd(10)} ${bound.padEnd(8)} ${f(m.rho, 2).padEnd(6)} | ${(m.pWait === null ? 'n/a ρ≥1' : f(m.pWait * 100) + '%').padEnd(15)} ${(m.refused === null ? '—' : f(m.refused * 100, 2) + '%').padEnd(9)} | ${sim ? `${f(sim.served, 0).padEnd(12)} ${(f(sim.refused * 100, 2) + '%').padEnd(9)} ${f(sim.inSloPerSec, 0).padEnd(9)} ${(f(sim.inSloShare * 100, 1) + '%').padEnd(8)} ${f(sim.p50, 0).padEnd(5)} ${f(sim.p99, 0)}` : ''}${capNote}`);
}

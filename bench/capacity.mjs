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

function model(lambda, c, S) {
  const mu = 1000 / S; // per socket, per second
  const a = lambda / mu;
  const rho = a / c;
  const q = n('queue-ms') / 1000, slo = (n('slo-ms') - n('rtt-ms')) / 1000;
  if (rho >= 1) {
    // Saturated: throughput is c·μ; everything above it is refused (bounded queue), the rest waits up to queueMs.
    const served = c * mu;
    return { rho, pWait: 1, meanWaitMs: n('queue-ms'), refused: 1 - served / lambda, served, goodputShare: null };
  }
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
console.log('offered/s  bound    util   P(wait)  mean wait  refused   served/s   in-SLO share');
for (const lambda of o.rates.split(',').map(Number)) {
  const limit = Math.min(cpuCap, objCap);
  const bound = limit < sockCap && lambda > limit ? (cpuCap <= objCap ? 'cpu' : 'objects') : 'sockets';
  let m = model(lambda, c, S);
  if (lambda > limit && limit < sockCap) m = { ...m, served: limit, refused: 1 - limit / lambda };
  const f = (x, d = 1) => (x === null ? '—' : x.toFixed(d));
  console.log(`${String(lambda).padEnd(10)} ${bound.padEnd(8)} ${f(Math.min(m.rho, 9.99), 2).padEnd(6)} ${f(m.pWait * 100) + '%'}`.padEnd(42) + `${(f(m.meanWaitMs) + ' ms').padEnd(11)}${(f(m.refused * 100, 2) + '%').padEnd(10)}${f(m.served, 0).padEnd(11)}${m.goodputShare === null ? '—' : f(m.goodputShare * 100, 1) + '%'}`);
}

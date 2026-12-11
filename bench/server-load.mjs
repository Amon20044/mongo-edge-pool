#!/usr/bin/env node
// Open-loop load against mep-server (HTTP+BSON): fulfilment, ok/s, goodput within the SLO, latency,
// refusals, and the server's CPU (ps) per step. Same workload as the playground: 95% findOne by _id,
// 5% insertOne.   MEP_URL=… MEP_TOKEN=… MEP_PID=… node bench/server-load.mjs --steps 1000,2000,2100,2500,3000
import http from 'node:http';
import http2 from 'node:http2';
import { execSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { BSON } from 'mongodb';
const { values: o } = parseArgs({ options: { steps: { type: 'string', default: '1000,2000,2100,2500,3000' }, sec: { type: 'string', default: '20' }, slo: { type: 'string', default: '500' }, h2: { type: 'string', default: '0' }, sessions: { type: 'string', default: '4' }, write: { type: 'string', default: '0.05' } } });
const u = new URL(process.env.MEP_URL ?? 'http://127.0.0.1:8787');
const agent = new http.Agent({ keepAlive: true, maxSockets: 4096 });
const token = process.env.MEP_TOKEN ?? '', pid = process.env.MEP_PID;
const cpuOf = () => { if (!pid) return 0; const [m, s] = execSync(`ps -o time= -p ${pid}`).toString().trim().split(':'); return Number(m) * 60 + Number(s); };
// HTTP/2 (h2c): many requests as streams over a few long-lived connections, so concurrency costs no
// new sockets, file descriptors, handshakes or ephemeral ports.
const h2 = o.h2 === '1' ? Array.from({ length: Number(o.sessions) }, () => http2.connect(u.origin)) : null;
let rr = 0;
const send2 = (body) => new Promise((resolve) => {
  const buf = BSON.serialize(body);
  const s = h2[rr++ % h2.length].request({ ':method': 'POST', ':path': '/v1/execute', 'content-type': 'application/bson', ...(token ? { authorization: `Bearer ${token}` } : {}) });
  let status = 0; const chunks = [];
  s.on('response', (h) => (status = h[':status'])); s.on('data', (c) => chunks.push(c));
  s.on('end', () => resolve({ status, body: Buffer.concat(chunks) })); s.on('error', (e) => resolve({ status: 0, error: e.code })); s.end(buf);
});
const send = (body) => (h2 ? send2(body) : send1(body));
const errors = {};
const send1 = (body) => new Promise((resolve) => {
  const buf = BSON.serialize(body);
  const req = http.request({ host: u.hostname, port: u.port, path: '/v1/execute', method: 'POST', agent, headers: { 'content-type': 'application/bson', 'content-length': buf.length, ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
    const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
  });
  req.on('error', (e) => resolve({ status: 0, error: e.code })); req.end(buf);
});
const pct = (a, p) => a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : null;
for (const rate of o.steps.split(',').map(Number)) {
  const sec = Number(o.sec), slo = Number(o.slo), lat = [], st = { sent: 0, ok: 0, inSlo: 0, busy: 0, failed: 0, net: 0 };
  const cpu0 = cpuOf(), t0 = performance.now(); let n = 0; const inflight = new Set();
  await new Promise((done) => { const tick = () => { const due = Math.min(Math.floor(((performance.now() - t0) / 1000) * rate), sec * rate);
    while (n < due) { const i = n++; const w = Math.random() < Number(o.write);
      const p = send({ v: 1, db: 'mep_playground', budgetMs: 10_000, calls: [w ? { coll: 'events', op: 'insertOne', args: [{ i, at: new Date(), v: 'y'.repeat(128) }] } : { coll: 'items', op: 'findOne', args: [{ _id: i % 5000 }] }] }).then((r) => {
        const ms = performance.now() - ts; st.sent++;
        if (r.status === 200) { const b = BSON.deserialize(r.body); if (b.ok) { st.ok++; lat.push(ms); if (ms <= slo) st.inSlo++; } else st.failed++; } else if (r.status === 503) st.busy++; else { st.net++; errors[r.error ?? r.status] = (errors[r.error ?? r.status] ?? 0) + 1; } });
      const ts = performance.now(); inflight.add(p); p.finally(() => inflight.delete(p)); }
    if (performance.now() - t0 >= sec * 1000) return done(); setTimeout(tick, 2); }; tick(); });
  await Promise.all(inflight); const wall = (performance.now() - t0) / 1000, cpu = cpuOf() - cpu0; lat.sort((a, b) => a - b);
  const offered = rate * sec;
  console.log(`offered ${rate}/s: fulfilled ${((100 * st.ok) / offered).toFixed(2)}% | ok ${(st.ok / wall).toFixed(0)}/s | goodput ≤${slo}ms ${(st.inSlo / wall).toFixed(0)}/s | p50/p95/p99 ${pct(lat, 0.5)?.toFixed(0)}/${pct(lat, 0.95)?.toFixed(0)}/${pct(lat, 0.99)?.toFixed(0)} ms | refused ${st.busy} failed ${st.failed} net ${st.net} | server CPU ${(cpu / wall).toFixed(2)} cores, ${((cpu * 1e6) / Math.max(1, st.ok)).toFixed(0)} µs per ok call${Object.keys(errors).length ? ' | net errors ' + JSON.stringify(errors) : ''}`);
  for (const k of Object.keys(errors)) delete errors[k];
}
agent.destroy(); for (const s of h2 ?? []) s.close();

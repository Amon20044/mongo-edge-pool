#!/usr/bin/env node
// Open-loop load test for a deployed Worker that uses mongo-edge-pool. No dependencies.
//
//   node bench/remote.mjs https://my-api.example.workers.dev/items --rps 50 --duration 30
//
// Requests start on a fixed schedule (--rps), whatever the responses do: a slow response does not
// lower the offered rate. Latency is measured from each request's scheduled start, so a late timer
// counts against the result, not in its favor. --concurrency caps requests in flight; a request
// that would go over the cap is not sent and is counted as "skipped" (if you see any, the client
// machine or the cap is the bottleneck, not the Worker).
//
// From each response it reads Server-Timing, which the pool adds:
//   edge;dur=…;desc="pool-N"   which pool object answered, and the time inside the Worker
//   overflow;desc="N"          the request was refused by a busy object and N objects were tried
//   object;dur=…;desc="SIN"    the time inside the object, and the Cloudflare location it runs in
//   queue;dur=…                waited for an idle close to finish
// and the Worker's location from the cf-ray header.

import { cpus, release, type } from 'node:os';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELP = `
node bench/remote.mjs <url> [options]

  --rps <n>              requests started per second (default 20)
  --duration <s>         measured seconds (default 30)
  --warmup <s>           seconds at the same rate before measuring (default 0)
  --concurrency <n>      most requests in flight; extra ones are skipped (default 64)
  --method <verb>        HTTP method (default GET)
  --header, -H <k: v>    request header, repeatable
  --body <text>          request body (for POST and PUT)
  --timeout <s>          per-request timeout (default 10)
  --out <file>           result JSON path (default bench/results/remote-<time>.json)
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rps: { type: 'string', default: '20' },
    duration: { type: 'string', default: '30' },
    warmup: { type: 'string', default: '0' },
    concurrency: { type: 'string', default: '64' },
    method: { type: 'string', default: 'GET' },
    header: { type: 'string', short: 'H', multiple: true, default: [] },
    body: { type: 'string' },
    timeout: { type: 'string', default: '10' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});
if (values.help || positionals.length !== 1) {
  process.stdout.write(`${HELP.trim()}\n`);
  process.exit(values.help ? 0 : 1);
}

const num = (name, min) => {
  const n = Number(values[name]);
  if (!Number.isFinite(n) || n < min) throw new Error(`--${name} must be a number ≥ ${min}`);
  return n;
};
const url = new URL(positionals[0]);
const rps = num('rps', 0.1);
const durationS = num('duration', 1);
const warmupS = num('warmup', 0);
const maxInFlight = num('concurrency', 1);
const timeoutMs = num('timeout', 0.1) * 1000;
const method = values.method.toUpperCase();
const headers = new Headers();
for (const h of values.header) {
  const i = h.indexOf(':');
  if (i < 1) throw new Error(`--header must look like "name: value", got ${JSON.stringify(h)}`);
  headers.append(h.slice(0, i).trim(), h.slice(i + 1).trim());
}

// ── Helpers (kept local so this file has no imports outside Node.js) ─────────────────────────────
const round = (n, d = 2) => (Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : null);
function pct(values, p) {
  if (!values.length) return null;
  const sorted = Float64Array.from(values).sort();
  return round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]);
}
function parseServerTiming(value) {
  if (!value) return [];
  return value.split(',').map((part) => {
    const [name, ...params] = part.trim().split(';').map((s) => s.trim());
    const entry = { name };
    for (const param of params) {
      const eq = param.indexOf('=');
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim();
      let val = param.slice(eq + 1).trim();
      if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
      if (key === 'dur') entry.dur = Number(val);
      if (key === 'desc') entry.desc = val;
    }
    return entry;
  });
}
const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
const share = (map, total) => Object.fromEntries([...map].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, { count: v, pct: round((100 * v) / total, 1) }]));
function table(rows) {
  const w = Math.max(...rows.map(([k]) => k.length));
  return rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`).join('\n');
}

// ── Load ─────────────────────────────────────────────────────────────────────────────────────────
const results = [];
let inFlight = 0;
let skipped = 0;
let sent = 0;
const intervalNs = BigInt(Math.round(1e9 / rps));
const total = Math.round(rps * (warmupS + durationS));
const warmupCount = Math.round(rps * warmupS);
const t0 = process.hrtime.bigint() + 50_000_000n; // start 50 ms from now
const pending = new Set();

async function one(index, scheduled) {
  inFlight += 1;
  const record = { index, measured: index >= warmupCount, status: 0, ms: null, error: null, timing: [], ray: null };
  try {
    const response = await fetch(url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : values.body, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    await response.arrayBuffer();
    record.status = response.status;
    record.timing = parseServerTiming(response.headers.get('server-timing'));
    record.ray = response.headers.get('cf-ray');
  } catch (error) {
    record.error = error?.name === 'TimeoutError' ? 'timeout' : `${error?.name ?? 'Error'}: ${error?.cause?.code ?? error?.message ?? error}`;
  }
  record.ms = Number(process.hrtime.bigint() - scheduled) / 1e6;
  inFlight -= 1;
  results.push(record);
}

function sleepUntil(ns) {
  const ms = Number(ns - process.hrtime.bigint()) / 1e6;
  return ms > 1 ? new Promise((resolve) => setTimeout(resolve, ms - 0.5)) : ms > 0 ? new Promise((resolve) => setImmediate(resolve)) : null;
}

console.log(`${method} ${url.origin}${url.pathname}  ${rps} req/s for ${durationS}s${warmupS ? ` after ${warmupS}s warm-up` : ''}, at most ${maxInFlight} in flight\n`);
let nextReport = 5;
for (let i = 0; i < total; i += 1) {
  const scheduled = t0 + BigInt(i) * intervalNs;
  for (let wait = sleepUntil(scheduled); wait; wait = sleepUntil(scheduled)) await wait;
  if (inFlight >= maxInFlight) {
    if (i >= warmupCount) skipped += 1;
    continue;
  }
  sent += 1;
  const p = one(i, scheduled);
  pending.add(p);
  p.finally(() => pending.delete(p));
  const elapsedS = Number(process.hrtime.bigint() - t0) / 1e9;
  if (elapsedS >= nextReport) {
    nextReport += 5;
    const done = results.length;
    console.log(`  ${Math.round(elapsedS)}s  sent ${sent}  done ${done}  in flight ${inFlight}  skipped ${skipped}`);
  }
}
const sendWindowS = Number(process.hrtime.bigint() - t0) / 1e9;
await Promise.all(pending);

// ── Report ───────────────────────────────────────────────────────────────────────────────────────
const measured = results.filter((r) => r.measured);
const answered = measured.filter((r) => r.status > 0);
const ok = answered.filter((r) => r.status >= 200 && r.status < 400);
const latencies = ok.map((r) => r.ms);
const statuses = new Map();
const errors = new Map();
const servedBy = new Map();
const objectColo = new Map();
const workerColo = new Map();
const overflowAttempts = new Map();
const objectDur = [];
const edgeDur = [];
const queueDur = [];
let overflowed = 0;
let withPoolTiming = 0;
for (const r of measured) {
  if (r.error) count(errors, r.error);
  else count(statuses, String(r.status));
  if (!r.status) continue;
  const edge = r.timing.find((t) => t.name === 'edge');
  const object = r.timing.find((t) => t.name === 'object');
  const overflow = r.timing.find((t) => t.name === 'overflow');
  const queue = r.timing.find((t) => t.name === 'queue');
  if (edge) {
    withPoolTiming += 1;
    count(servedBy, edge.desc ?? '(none)');
    if (Number.isFinite(edge.dur)) edgeDur.push(edge.dur);
  }
  if (object) {
    if (Number.isFinite(object.dur)) objectDur.push(object.dur);
    count(objectColo, object.desc ?? '(unknown)');
  }
  if (overflow) {
    overflowed += 1;
    count(overflowAttempts, overflow.desc ?? '?');
  }
  if (queue && Number.isFinite(queue.dur)) queueDur.push(queue.dur);
  const colo = /-([A-Z]{3})$/.exec(r.ray ?? '')?.[1];
  if (colo) count(workerColo, colo);
}

const summary = {
  offeredRps: rps,
  scheduled: total - warmupCount,
  sent: measured.length,
  skipped,
  answered: answered.length,
  ok: ok.length,
  achievedOkRps: round(ok.length / durationS, 1),
  errors: Object.fromEntries(errors),
  statusCodes: Object.fromEntries([...statuses].sort()),
  latencyMs: { p50: pct(latencies, 50), p90: pct(latencies, 90), p95: pct(latencies, 95), p99: pct(latencies, 99), max: pct(latencies, 100) },
  serverTiming: {
    responsesWithPoolTiming: withPoolTiming,
    servedBy: share(servedBy, withPoolTiming || 1),
    overflowRatePct: answered.length ? round((100 * overflowed) / answered.length, 2) : null,
    overflowAttempts: Object.fromEntries(overflowAttempts),
    edgeDurMs: { p50: pct(edgeDur, 50), p95: pct(edgeDur, 95) },
    objectDurMs: { p50: pct(objectDur, 50), p95: pct(objectDur, 95) },
    queueDurMs: queueDur.length ? { count: queueDur.length, p50: pct(queueDur, 50), max: pct(queueDur, 100) } : null,
    objectColo: share(objectColo, objectDur.length || 1),
  },
  workerColo: share(workerColo, [...workerColo.values()].reduce((a, b) => a + b, 0) || 1),
  sendWindowSeconds: round(sendWindowS, 2),
};

const fmtShare = (obj) => Object.entries(obj).map(([k, v]) => `${k} ${v.pct}%`).join(', ') || '-';
console.log(`\n${table([
  ['offered', `${rps} req/s for ${durationS}s (${summary.scheduled} scheduled)`],
  ['sent / skipped', `${summary.sent} / ${skipped}`],
  ['ok', `${summary.ok} (${summary.achievedOkRps} req/s)`],
  ['status codes', Object.entries(summary.statusCodes).map(([k, v]) => `${k}: ${v}`).join(', ') || '-'],
  ['errors', Object.entries(summary.errors).map(([k, v]) => `${k}: ${v}`).join(', ') || 'none'],
  ['latency ms', `p50 ${summary.latencyMs.p50}  p90 ${summary.latencyMs.p90}  p95 ${summary.latencyMs.p95}  p99 ${summary.latencyMs.p99}  max ${summary.latencyMs.max}`],
  ['served by', fmtShare(summary.serverTiming.servedBy)],
  ['overflow', summary.serverTiming.overflowRatePct === null ? '-' : `${summary.serverTiming.overflowRatePct}% of responses`],
  ['edge;dur ms', `p50 ${summary.serverTiming.edgeDurMs.p50}  p95 ${summary.serverTiming.edgeDurMs.p95}`],
  ['object;dur ms', `p50 ${summary.serverTiming.objectDurMs.p50}  p95 ${summary.serverTiming.objectDurMs.p95}`],
  ['queue;dur', summary.serverTiming.queueDurMs ? `${summary.serverTiming.queueDurMs.count} responses, max ${summary.serverTiming.queueDurMs.max} ms` : 'none'],
  ['object colo', fmtShare(summary.serverTiming.objectColo)],
  ['worker colo', fmtShare(summary.workerColo)],
])}`);
if (!withPoolTiming && answered.length) console.log('\n  No Server-Timing "edge" entries: is this route served through createPool().fetch()?');
if (skipped) console.log(`\n  ${skipped} requests were skipped because ${maxInFlight} were already in flight. Raise --concurrency, or lower --rps.`);

// ── Result file ──────────────────────────────────────────────────────────────────────────────────
const here = dirname(fileURLToPath(import.meta.url));
let gitCommit = null;
try {
  gitCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: here, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {
  // not a git checkout
}
const result = {
  benchmark: 'remote',
  environment: { node: process.version, os: `${type()} ${release()} (${process.platform}/${process.arch})`, cpuModel: cpus()[0]?.model?.trim() ?? 'unknown', cpuCount: cpus().length, gitCommit, startedAt: new Date().toISOString() },
  // The query string is left out: it can carry tokens.
  parameters: { url: `${url.origin}${url.pathname}`, method, rps, durationSeconds: durationS, warmupSeconds: warmupS, concurrency: maxInFlight, timeoutSeconds: timeoutMs / 1000, headerNames: [...headers.keys()] },
  summary,
};
const file = values.out ?? join(here, 'results', `remote-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
console.log(`\nwrote ${relative(process.cwd(), file) || file}`);

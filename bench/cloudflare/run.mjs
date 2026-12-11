// Orchestrates a stepped load test through the mep-stress-gen fleet and prints a table per step.
//   node run.mjs --mode http|mep --steps 25,50,100 --step-sec 45 --per-gen 10 [--chaos-at 2]
// Env: GEN_URL, BENCH_KEY. http mode reads EGL staging tokens via egl-loadtest (never printed).
import { writeFileSync, mkdirSync } from 'node:fs';
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] === undefined ? 'true' : all[i + 1]]] : a), []));
const mode = args.mode ?? 'mep';
const steps = (args.steps ?? '25,50').split(',').map(Number);
const stepSec = Number(args['step-sec'] ?? 45);
const perGen = Number(args['per-gen'] ?? 10);
const idleSec = Number(args['idle-sec'] ?? 5);
const GEN = process.env.GEN_URL, KEY = process.env.BENCH_KEY;
const NB = 160, edge = (b) => Math.pow(1.08, b);
const pct = (hist, q) => { const n = hist.reduce((s, x) => s + x, 0); let c = 0; for (let b = 0; b < hist.length; b++) { c += hist[b]; if (c >= q * n) return Math.round(edge(b)); } return null; };

let httpSpec = null;
if (mode === 'http') {
  const LT = '/Users/apple/Desktop/EGL/egl-loadtest';
  const { loadTokens } = await import(`${LT}/src/auth/tokenStore.mjs`);
  const { createTokenPool } = await import(`${LT}/src/auth/tokenPool.mjs`);
  const { APP_ROUTES, createRoutePicker } = await import(`${LT}/src/scenarios/appRoutes.mjs`);
  const { readFileSync } = await import('node:fs');
  const discovery = JSON.parse(readFileSync(`${LT}/results/discovery.json`, 'utf8'));
  const sessions = Object.values(loadTokens().users);
  // refresh anything expiring within the whole run (+5 min)
  const runMs = steps.length * (stepSec + idleSec) * 1000 + 5 * 60_000;
  const pool = createTokenPool(sessions, { refreshAheadMs: Math.min(runMs, 14 * 60_000), log: (m) => console.log('  tokens:', m) });
  await pool.start(); await pool.stop();
  const users = sessions.map((_, i) => ({ token: pool.token(i), device: pool.deviceId(i) }));
  const pick = createRoutePicker(APP_ROUTES, discovery);
  const paths = Array.from({ length: 600 }, () => pick());
  httpSpec = { base: process.env.TARGET_URL ?? 'https://egl-api-staging.evolvegamers-egl.workers.dev', paths, users };
  console.log(`http: ${users.length} users (refreshed ${pool.stats.refreshed}, failed ${pool.stats.failed}), ${new Set(paths.map((p) => p.name)).size} routes`);
}

const results = [];
for (const [si, rps] of steps.entries()) {
  const gens = Math.max(1, Math.ceil(rps / perGen));
  const spec = { mode, rps: rps / gens, durationSec: stepSec, timeoutMs: 15_000, ...(mode === 'http' ? { http: httpSpec } : { fake: args.fake === 'true', mep: { db: 'egl_staging', mix: {} } }) };
  process.stdout.write(`step ${rps} req/s (${gens} gens × ${(rps / gens).toFixed(1)}) … `);
  const t = Date.now();
  if (args['chaos-at'] && Number(args['chaos-at']) === si) {
    const { spawn } = await import('node:child_process');
    setTimeout(() => { console.log('\n  chaos: redeploying mep-stress-pool now'); spawn('/Users/apple/Desktop/EGL/Backend/node_modules/.bin/wrangler', ['deploy', '-c', 'pool/wrangler.jsonc', '--var', `CHAOS:${Date.now()}`], { stdio: 'ignore', env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: 'e93b4072ac2ff83ad8f1df366a80fa99' } }); }, (stepSec * 1000) / 3);
  }
  const parts = await Promise.all(Array.from({ length: gens }, (_, i) => fetch(`${GEN}/run?i=${i}`, { method: 'POST', headers: { 'x-bench-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify(spec) }).then(async (r) => (r.ok ? r.json() : { fail: `${r.status} ${(await r.text()).slice(0, 200)}` })).catch((e) => ({ fail: String(e) }))));
  const ok = parts.filter((p) => !p.fail);
  const hist = new Array(NB).fill(0); const status = {}, errors = {}, routes = {}, st = {}; const colos = {};
  let sent = 0, done = 0, good = 0, maxIn = 0, lag = 0;
  for (const p of ok) {
    p.hist.forEach((x, b) => (hist[b] += x)); sent += p.sent; done += p.done; good += p.ok; maxIn = Math.max(maxIn, p.maxInflight); lag = Math.max(lag, p.startLagMs);
    for (const [k, v] of Object.entries(p.status)) status[k] = (status[k] ?? 0) + v;
    for (const [k, v] of Object.entries(p.errors)) errors[k] = (errors[k] ?? 0) + v;
    for (const [k, v] of Object.entries(p.routes)) { const r = (routes[k] ??= { n: 0, err: 0, sum: 0, max: 0 }); r.n += v.n; r.err += v.err; r.sum += v.sum; r.max = Math.max(r.max, v.max); }
    for (const [k, [s, n]] of Object.entries(p.st)) { const x = (st[k] ??= [0, 0]); x[0] += s; x[1] += n; }
    colos[p.colo] = (colos[p.colo] ?? 0) + 1;
  }
  const row = { rps, gens, genFailures: parts.length - ok.length, sent, done, ok: good, okRps: +(good / stepSec).toFixed(1), errRate: +(1 - good / Math.max(1, done)).toFixed(4), p50: pct(hist, 0.5), p95: pct(hist, 0.95), p99: pct(hist, 0.99), p999: pct(hist, 0.999), maxInflightPerGen: maxIn, genLag: lag, colos, status, errors, serverTiming: Object.fromEntries(Object.entries(st).map(([k, [s, n]]) => [k, +(s / n).toFixed(1)])), routes: Object.fromEntries(Object.entries(routes).map(([k, r]) => [k, { n: r.n, err: r.err, avg: Math.round(r.sum / r.n), max: r.max }])), wallSec: (Date.now() - t) / 1000, clientStats: ok.map((p) => p.client).filter(Boolean).slice(0, 1) };
  results.push(row);
  console.log(`ok ${row.okRps}/s err ${(row.errRate * 100).toFixed(2)}% p50 ${row.p50} p95 ${row.p95} p99 ${row.p99} p99.9 ${row.p999} ms  inflight/gen ${maxIn} lag ${lag} ${JSON.stringify(colos)}`);
  if (Object.keys(errors).length) console.log('   errors', JSON.stringify(errors).slice(0, 600));
  if (row.genFailures) console.log('   generator failures', parts.filter((p) => p.fail).map((p) => p.fail).slice(0, 3));
  if (Object.keys(row.serverTiming).length) console.log('   server-timing avg', JSON.stringify(row.serverTiming));
  if (row.errRate > 0.2) { console.log('stopping: error rate above 20%'); break; }
  if (idleSec) await new Promise((r) => setTimeout(r, idleSec * 1000));
}
mkdirSync('results', { recursive: true });
const file = `results/${new Date().toISOString().replace(/[:.]/g, '-')}-${mode}.json`;
writeFileSync(file, JSON.stringify({ mode, steps, stepSec, perGen, args, results }, null, 2));
console.log('saved', file);

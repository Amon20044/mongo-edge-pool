// v3 experiments E0/E1: one run = fresh objects (unique prefix), a sequence of open-loop steps,
// client traces (deduplicated per isolate, as per-step deltas) and every object's stats per step.
//
//   node exp.mjs --variant S8 --size 8 --steps 1600,4800 --step-sec 30 [--instrument 0] [--label x]
//
// Env: GEN_URL, BENCH_KEY. Raw JSON goes to results/exp-<label>-<prefix>.json.
import { writeFileSync, mkdirSync } from 'node:fs';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const variant = arg('variant', 'S8');
const size = Number(arg('size', 8));
const steps = arg('steps', '1600,4800').split(',').map(Number);
const stepSec = Number(arg('step-sec', 30));
const perGen = Number(arg('per-gen', 40));
const instrument = arg('instrument', '1') !== '0';
const label = arg('label', variant);
const prefix = arg('prefix', `e${Date.now().toString(36)}`);
const GEN = process.env.GEN_URL, KEY = process.env.BENCH_KEY;
const H = { 'x-bench-key': KEY, 'content-type': 'application/json' };

// Generator histogram: ×1.08 buckets (gen/index.mjs). Trace histogram: ×1.25 buckets (src/core/trace.ts).
const pctG = (h, q) => { const n = h.reduce((s, x) => s + x, 0); let c = 0; for (let b = 0; b < h.length; b++) { c += h[b]; if (n && c >= q * n) return Math.round(1.08 ** b); } return null; };
const pctT = (h, q) => { const n = h.buckets.reduce((s, x) => s + x, 0); let c = 0; for (let b = 0; b < h.buckets.length; b++) { c += h.buckets[b]; if (n && c >= q * n) return b === 0 ? '<1' : Math.round(1.25 ** b); } return null; };
const subHist = (a, b) => ({ buckets: a.buckets.map((x, i) => x - (b?.buckets[i] ?? 0)), count: a.count - (b?.count ?? 0), sum: a.sum - (b?.sum ?? 0), max: a.max });
const addHist = (a, b) => (a ? { buckets: a.buckets.map((x, i) => x + b.buckets[i]), count: a.count + b.count, sum: a.sum + b.sum, max: Math.max(a.max, b.max) } : b);
const subMap = (a = {}, b = {}) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v - (b[k] ?? 0)]).filter(([, v]) => v));
const addMap = (a, b) => { for (const [k, v] of Object.entries(b)) a[k] = (a[k] ?? 0) + v; return a; };
const HISTS = ['rtt', 'rttOk', 'svc', 'residual'];
const MAPS = ['attempts', 'served', 'sentTo', 'refusedBy', 'overloadedAt'];
const NUMS = ['calls', 'waitAttempts', 'spillAttempts'];
const diffTrace = (a, b) => Object.fromEntries([...HISTS.map((k) => [k, subHist(a[k], b?.[k])]), ...MAPS.map((k) => [k, subMap(a[k], b?.[k])]), ...NUMS.map((k) => [k, a[k] - (b?.[k] ?? 0)])]);

const prevTrace = new Map(); // isolate → cumulative trace after the previous step
let prevObjs = null;
const run = { label, variant, size, prefix, instrument, steps, stepSec, perGen, startedAt: new Date().toISOString(), results: [] };
console.log(`run ${label}: variant ${variant} size ${size} prefix ${prefix} instrument ${instrument}`);

for (const rps of steps) {
  const gens = Math.max(1, Math.ceil(rps / perGen));
  const spec = { mode: 'mep', variant, size, prefix, instrument, rps: rps / gens, durationSec: stepSec, timeoutMs: 15_000, mep: { db: 'bench', mix: {} } };
  const t = Date.now();
  const parts = await Promise.all(Array.from({ length: gens }, (_, i) => fetch(`${GEN}/run?i=${i}`, { method: 'POST', headers: H, body: JSON.stringify(spec) }).then(async (r) => (r.ok ? r.json() : { fail: `${r.status} ${(await r.text()).slice(0, 200)}` })).catch((e) => ({ fail: String(e) }))));
  const ok = parts.filter((p) => !p.fail);
  const hist = new Array(160).fill(0); const drift = { buckets: new Array(64).fill(0) }; const errors = {}; let done = 0, good = 0, maxIn = 0, lag = 0;
  const byIsolate = new Map();
  for (const p of ok) {
    p.hist.forEach((x, b) => (hist[b] += x)); done += p.done; good += p.ok; maxIn = Math.max(maxIn, p.maxInflight); lag = Math.max(lag, p.startLagMs);
    addMap(errors, p.errors);
    p.drift?.forEach((x, b) => (drift.buckets[b] += x));
    const tr = p.client?.trace; if (tr && (!byIsolate.has(p.isolate) || byIsolate.get(p.isolate).calls < tr.calls)) byIsolate.set(p.isolate, tr);
  }
  // Per-step client trace: delta per isolate, summed over isolates.
  let trace = null;
  for (const [iso, tr] of byIsolate) {
    const d = diffTrace(tr, prevTrace.get(iso)); prevTrace.set(iso, tr);
    if (!trace) trace = d; else { for (const k of HISTS) trace[k] = addHist(trace[k], d[k]); for (const k of MAPS) addMap(trace[k], d[k]); for (const k of NUMS) trace[k] += d[k]; }
  }
  // Per-step object stats: delta per object (same incarnation), else the whole new incarnation.
  const objs = await (await fetch(`${GEN}/objstats`, { method: 'POST', headers: H, body: JSON.stringify({ variant, prefix, size }) })).json();
  const objStep = objs.map((o) => {
    const ins = o.instrument; if (!ins) return { i: o.i, error: o.error ?? null };
    const p = prevObjs?.[o.i]?.instrument; const same = p && p.incarnation === ins.incarnation;
    return { i: o.i, isolate: ins.isolate, incarnation: ins.incarnation, reset: !!(p && !same), calls: ins.calls - (same ? p.calls : 0), ok: ins.ok - (same ? p.ok : 0), refused: subMap(ins.refused, same ? p.refused : {}), lag: subHist(ins.lag, same ? p.lag : null), failed: ins.failed - (same ? p.failed : 0), beatsIn: ins.beatsIn - (same ? p.beatsIn : 0), opens: ins.opens, maxActive: ins.maxActive, svc: subHist(ins.svc, same ? p.svc : null), limit: o.clusters?.[0]?.limit, gateLimit: o.clusters?.[0]?.gate?.limit, granted: o.clusters?.[0]?.coordinator?.granted ?? null, colo: o.colo };
  });
  prevObjs = objs;
  const row = { rps, gens, genFailures: parts.length - ok.length, okRps: +(good / stepSec).toFixed(1), errRate: +(1 - good / Math.max(1, done)).toFixed(4), p50: pctG(hist, 0.5), p95: pctG(hist, 0.95), p99: pctG(hist, 0.99), maxInflightPerGen: maxIn, genLag: lag, isolates: byIsolate.size, genDrift: drift, errors, trace, objects: objStep, wallSec: (Date.now() - t) / 1000 };
  run.results.push(row);
  // Summary
  const served = trace ? Object.values(trace.served).reduce((s, x) => s + x, 0) : 0;
  const share = trace ? Object.entries(trace.served).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, v]) => `${k}:${((100 * v) / served).toFixed(0)}%`).join(' ') : '';
  const active = objStep.filter((o) => o.calls > 0).length;
  const over = trace ? Object.values(trace.overloadedAt).reduce((s, x) => s + x, 0) : 0;
  console.log(`  ${rps}/s: ok ${row.okRps}/s err ${(row.errRate * 100).toFixed(2)}% p50 ${row.p50} p95 ${row.p95} p99 ${row.p99} | gens ${gens} isolates ${byIsolate.size} lag ${lag}`);
  if (trace) console.log(`    attempts/call ${(trace.sentTo && Object.values(trace.sentTo).reduce((s, x) => s + x, 0) / Math.max(1, trace.calls)).toFixed(2)} wait-attempts ${trace.waitAttempts} spill ${trace.spillAttempts} overloaded ${over} | rtt p50/p95/p99 ${pctT(trace.rtt, 0.5)}/${pctT(trace.rtt, 0.95)}/${pctT(trace.rtt, 0.99)} svc ${pctT(trace.svc, 0.5)}/${pctT(trace.svc, 0.95)}/${pctT(trace.svc, 0.99)} residual ${pctT(trace.residual, 0.5)}/${pctT(trace.residual, 0.95)}/${pctT(trace.residual, 0.99)} | served by ${active} objects, top ${share}`);
  const lagAll = objStep.reduce((a, o) => (o.lag ? addHist(a, o.lag) : a), null);
  console.log(`    loop lag (timer drift, ms) objects p50/p95/p99/max ${lagAll ? `${pctT(lagAll, 0.5)}/${pctT(lagAll, 0.95)}/${pctT(lagAll, 0.99)}/${Math.round(lagAll.max)}` : '-'} | generators p50/p95/p99 ${pctT(drift, 0.5)}/${pctT(drift, 0.95)}/${pctT(drift, 0.99)}`);
  const gl = objStep.map((o) => o.gateLimit).filter((x) => typeof x === 'number').sort((a, b) => a - b);
  const refusedTotal = objStep.reduce((n, o) => n + Object.values(o.refused ?? {}).reduce((a, b) => a + b, 0), 0), callsTotal = objStep.reduce((n, o) => n + (o.calls ?? 0), 0);
  console.log(`    gate limits at end min/median/max ${gl[0]}/${gl[Math.floor(gl.length / 2)]}/${gl.at(-1)} | object-side refusals ${refusedTotal} of ${callsTotal} delivered calls (${((100 * refusedTotal) / Math.max(1, callsTotal)).toFixed(0)}%)`);
  const byIso = {};
  for (const o of objStep) if (o.isolate) { const g = (byIso[o.isolate] ??= { objects: [], calls: 0, lagSum: 0 }); g.objects.push(o.i); g.calls += o.calls; g.lagSum += o.lag?.sum ?? 0; }
  console.log(`    isolates hosting objects: ${Object.keys(byIso).length} → ` + Object.values(byIso).sort((a, b) => b.calls - a.calls).map((g) => `[${g.objects.join(',')}] ${(g.calls / stepSec).toFixed(0)} calls/s, stalled ${((100 * g.lagSum) / g.objects.length / (stepSec * 1000)).toFixed(0)}%`).join(' | '));
  const o0 = objStep[0];
  if (o0 && o0.calls !== undefined) console.log(`    pool-0: calls ${o0.calls} beatsIn ${o0.beatsIn} refused ${JSON.stringify(o0.refused)} svc p95 ${pctT(o0.svc, 0.95)} maxActive ${o0.maxActive} gate ${o0.gateLimit} | resets ${objStep.filter((o) => o.reset).length} colos ${JSON.stringify(objStep.reduce((m, o) => ((m[o.colo] = (m[o.colo] ?? 0) + 1), m), {}))}`);
  if (Object.keys(errors).length) console.log('    errors', JSON.stringify(errors).slice(0, 400));
  await new Promise((r) => setTimeout(r, 3000));
}
mkdirSync('results', { recursive: true });
const file = `results/exp-${label}-${prefix}.json`;
writeFileSync(file, JSON.stringify(run, null, 1));
console.log('  saved', file);

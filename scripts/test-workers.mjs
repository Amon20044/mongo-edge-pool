// End-to-end test in Cloudflare's runtime: runs test/workers/app under `wrangler dev` (workerd, real
// Durable Objects and RPC) against a real MongoDB server, calls every route, and fails on any
// failed check.
//
//   npm run build && npm run test:workers
//
// Needs network access once, to download wrangler and a MongoDB binary.
import { spawn } from 'node:child_process';
import { writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'test/workers/app');
const port = Number(process.env.PORT) || 8799;
const WRANGLER = process.env.WRANGLER ?? 'wrangler@4.171.1';
const base = `http://127.0.0.1:${port}`;

// A replica set: transactions and idempotency keys need one (Atlas clusters are replica sets).
const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, ip: '127.0.0.1' }, instanceOpts: [{ ip: '127.0.0.1' }] });
const uri = mongo.getUri();
writeFileSync(join(app, '.dev.vars'), `MONGODB_URI=${uri}\n`);

const dev = spawn('npx', ['-y', WRANGLER, 'dev', '--port', String(port), '--ip', '127.0.0.1', '--log-level', 'warn'], { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
let output = '';
dev.stdout.on('data', (d) => (output += d));
dev.stderr.on('data', (d) => (output += d));

let failed = 0;
try {
  await waitForServer();
  const run = `r${Date.now()}`;
  for (const route of ['/rpc', '/crud', '/concurrent', '/nobson', '/busy', '/cursor', '/tx', '/idem', '/dynamic', '/coordinator', '/limits', '/board', '/auto']) {
    const res = await fetch(`${base}${route}?run=${run}`);
    const body = await res.json().catch(async () => ({ ok: false, checks: [{ name: 'response was not JSON', ok: false, detail: await res.text() }] }));
    console.log(`\n${body.ok ? '✔' : '✖'} ${route}`);
    for (const c of body.checks) {
      console.log(`  ${c.ok ? '✔' : '✖'} ${c.name}${c.ok || c.detail === undefined ? '' : `\n      ${JSON.stringify(c.detail)}`}`);
      if (!c.ok) failed += 1;
    }
  }
  if (process.env.LOAD !== '0') failed += await load(run);
} catch (error) {
  failed += 1;
  console.error('\n✖ the Worker did not run:', error.message);
  console.error(output.slice(-4000));
} finally {
  dev.kill('SIGTERM');
  rmSync(join(app, '.dev.vars'), { force: true });
  await mongo.stop();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed in workerd');
process.exit(failed ? 1 : 0);

/**
 * Load: `waves` rounds of `parallel` Worker invocations at once, each running `n` mixed calls
 * (1 insert : 3 finds), with the pool board on and off. Fails on any error other than a clean busy
 * refusal. Latencies are local (workerd and mongod on this machine): compare them, do not quote them.
 */
async function load(run) {
  const n = Number(process.env.LOAD_N ?? 100);
  const parallel = Number(process.env.LOAD_PARALLEL ?? 8);
  const waves = Number(process.env.LOAD_WAVES ?? 6);
  const q = (xs, p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]?.toFixed(1);
  let bad = 0;
  const modes = ['on', 'mongo', 'off'];
  console.log(`\nload: ${waves} waves × ${parallel} invocations × ${n} calls per mode, modes interleaved (on = coordinator, mongo = MongoDB board, off = no shared table)`);
  const out = Object.fromEntries(modes.map((m) => [m, { lat: [], busy: 0, errors: 0 }]));
  for (let w = 0; w < waves * modes.length; w += 1) {
    const board = modes[w % modes.length];
    const bodies = await Promise.all(Array.from({ length: parallel }, () => fetch(`${base}/load?n=${n}&board=${board}&run=${run}`).then((r) => r.json())));
    if (w < modes.length) continue; // one warm-up wave per mode
    for (const b of bodies) {
      out[board].lat.push(...b.lat);
      out[board].busy += b.busy;
      out[board].errors += b.errors;
    }
  }
  for (const mode of modes) {
    const r = out[mode];
    r.lat.sort((a, b) => a - b);
    console.log(`  ${mode.padEnd(5)}  calls ${r.lat.length + r.busy + r.errors}  ok ${r.lat.length}  busy ${r.busy}  errors ${r.errors}  p50 ${q(r.lat, 0.5)} ms  p95 ${q(r.lat, 0.95)} ms  p99 ${q(r.lat, 0.99)} ms`);
    if (r.errors) bad += 1;
  }
  console.log(`  ${bad ? '✖' : '✔'} no errors other than clean busy refusals`);
  return bad;
}

async function waitForServer() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (dev.exitCode !== null) throw new Error(`wrangler dev exited with ${dev.exitCode}`);
    try {
      const res = await fetch(`${base}/`);
      if (res.status === 404) return; // the app answers unknown routes with 404: it is up
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start within 120 s');
}

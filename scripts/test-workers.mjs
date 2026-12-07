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
import { MongoMemoryServer } from 'mongodb-memory-server';

const root = resolve(import.meta.dirname, '..');
const app = join(root, 'test/workers/app');
const port = Number(process.env.PORT) || 8799;
const WRANGLER = process.env.WRANGLER ?? 'wrangler@4.171.1';
const base = `http://127.0.0.1:${port}`;

const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1' } });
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
  for (const route of ['/rpc', '/crud', '/concurrent', '/nobson', '/busy']) {
    const res = await fetch(`${base}${route}?run=${run}`);
    const body = await res.json().catch(async () => ({ ok: false, checks: [{ name: 'response was not JSON', ok: false, detail: await res.text() }] }));
    console.log(`\n${body.ok ? '✔' : '✖'} ${route}`);
    for (const c of body.checks) {
      console.log(`  ${c.ok ? '✔' : '✖'} ${c.name}${c.ok || c.detail === undefined ? '' : `\n      ${JSON.stringify(c.detail)}`}`);
      if (!c.ok) failed += 1;
    }
  }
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

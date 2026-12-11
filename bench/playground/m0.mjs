#!/usr/bin/env node
// A local stand-in for an Atlas free (M0) cluster, for the MEP playground. Real MongoDB, no cloud.
//
//   3-member replica set (mongod 8.2, SCRAM auth, keyFile), each member behind a wire proxy that adds:
//     - network: one-way delay rtt/2 (+ jitter) both ways, order kept per direction
//     - connection setup: one extra RTT + tls-ms before the first reply (TLS 1.3 on Atlas; auth here is real SCRAM)
//     - M0 limits (constraints.mjs): 500 connections per node (mongod maxConns), 100 data operations a
//       second across the cluster; past that, the connection that sent the op cools down for 1 s and its
//       queued ops go first when it resumes (Atlas docs). Internal (member↔member) traffic is exempt.
//     - op-ms: optional extra server time per data op (a stand-in for slower queries)
//
//   node bench/playground/m0.mjs up [--rtt-ms 2] [--jitter-ms 0.3] [--tls-ms 2] [--ops-per-sec 100] [--op-ms 0] [--max-conns 500]
//   node bench/playground/m0.mjs down
// `up` stays in the foreground (it hosts the proxies). Connection details: bench/playground/.data/m0.json (mode 600).
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { createServer as createHttp } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BSON, MongoClient } from 'mongodb';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = join(HERE, '.data');
const STATE = join(DATA, 'm0.json');
const MONGOD = process.env.MONGOD_BIN ?? join(homedir(), '.cache/mongodb-binaries/mongod-arm64-darwin-8.2.6');
const MEMBERS = [0, 1, 2].map((i) => ({ i, mongod: 27117 + i, proxy: 27217 + i }));
const STATS_PORT = 27299;

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    'rtt-ms': { type: 'string', default: '2' },
    'jitter-ms': { type: 'string', default: '0.3' },
    'tls-ms': { type: 'string', default: '2' },
    'ops-per-sec': { type: 'string', default: '100' },
    'op-ms': { type: 'string', default: '0' },
    'max-conns': { type: 'string', default: '500' },
    docs: { type: 'string', default: '5000' },
  },
});
const cfg = Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Number(v)]));
const cmd = positionals[0] ?? 'up';

if (cmd === 'down') {
  const st = existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : null;
  for (const pid of st?.pids ?? []) try { process.kill(pid, 'SIGTERM'); } catch {}
  console.log('stopped', st?.pids ?? []);
  process.exit(0);
}

// ── wire proxy ────────────────────────────────────────────────────────────────────────────────────
const DATA_OPS = new Set(['find', 'insert', 'update', 'delete', 'findAndModify', 'aggregate', 'count', 'distinct', 'getMore', 'bulkWrite']);
const stats = { dataOps: 0, cooldowns: 0, cooledOps: 0, connsOpen: 0, connsTotal: 0, internalConns: 0, bytesIn: 0, bytesOut: 0, perNode: MEMBERS.map(() => ({ connsOpen: 0, connsTotal: 0, dataOps: 0 })) };
const window = []; // timestamps of data ops in the last second, cluster-wide
const now = () => performance.now();
const delay = () => Math.max(0, cfg['rtt-ms'] / 2 + (Math.random() * 2 - 1) * cfg['jitter-ms']);

function windowFull(t) {
  while (window.length && window[0] <= t - 1000) window.shift();
  return cfg['ops-per-sec'] > 0 && window.length >= cfg['ops-per-sec'];
}

/** Ordered delayed writer: a chunk goes out no earlier than `at`, and never before the chunk ahead of it. */
function lane(sock) {
  let last = 0;
  return (buf, extra = 0) => {
    const at = Math.max(now() + delay() + extra, last);
    last = at;
    setTimeout(() => sock.destroyed || sock.write(buf), at - now());
  };
}

function commandOf(frame) {
  // OP_MSG: header(16) flagBits(4) then section kind 0 + BSON body
  if (frame.readInt32LE(12) !== 2013 || frame[20] !== 0) return { name: null, db: null, internal: false };
  const len = frame.readInt32LE(21);
  try {
    const doc = BSON.deserialize(frame.subarray(21, 21 + len), { promoteBuffers: true });
    const name = Object.keys(doc)[0];
    return { name, db: doc.$db ?? null, internal: Boolean(doc.internalClient) };
  } catch {
    return { name: null, db: null, internal: false };
  }
}

function startProxy(m) {
  const node = stats.perNode[m.i];
  createServer((client) => {
    const server = connect(m.mongod, '127.0.0.1');
    client.setNoDelay(true); server.setNoDelay(true);
    stats.connsOpen++; stats.connsTotal++; node.connsOpen++; node.connsTotal++;
    const toServer = lane(server), toClient = lane(client);
    let internal = null, firstReply = true, pending = Buffer.alloc(0);
    let coolUntil = 0; const held = []; let drainTimer = null;
    const forward = (frame, cmdName, extra) => toServer(frame, extra);
    const drain = () => {
      drainTimer = null;
      while (held.length) { const h = held.shift(); window.push(now()); forward(h, null, cfg['op-ms']); }
    };
    client.on('data', (chunk) => {
      stats.bytesIn += chunk.length;
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 4) {
        const len = pending.readInt32LE(0);
        if (pending.length < len) break;
        const frame = pending.subarray(0, len);
        pending = pending.subarray(len);
        const c = commandOf(frame);
        if (internal === null) { internal = c.internal; if (internal) stats.internalConns++; }
        const isData = !internal && DATA_OPS.has(c.name) && !['admin', 'local', 'config'].includes(c.db);
        if (!isData) { forward(frame, c.name, 0); continue; }
        stats.dataOps++; node.dataOps++;
        const t = now();
        if (held.length || t < coolUntil) { held.push(frame); stats.cooledOps++; continue; }
        if (windowFull(t)) {
          // Atlas: "a one second cooldown period before resuming the cluster's operations on a given connection";
          // queued operations on that connection go first when it resumes.
          coolUntil = t + 1000; stats.cooldowns++; stats.cooledOps++;
          held.push(frame);
          drainTimer = setTimeout(drain, 1000);
          continue;
        }
        window.push(t);
        forward(frame, c.name, cfg['op-ms']);
      }
    });
    server.on('data', (chunk) => {
      stats.bytesOut += chunk.length;
      // First reply on a client connection pays the TLS handshake Atlas would add (1 RTT + tls-ms).
      const extra = firstReply && !internal ? cfg['rtt-ms'] + cfg['tls-ms'] : 0;
      firstReply = false;
      toClient(chunk, extra);
    });
    const end = () => {
      if (client.destroyed && server.destroyed) return;
      client.destroy(); server.destroy();
      if (drainTimer) clearTimeout(drainTimer);
      stats.connsOpen--; node.connsOpen--;
    };
    client.on('error', end).on('close', end);
    server.on('error', end).on('close', end);
  }).listen(m.proxy, '127.0.0.1');
}

// ── cluster ───────────────────────────────────────────────────────────────────────────────────────
mkdirSync(DATA, { recursive: true });
const keyFile = join(DATA, 'keyfile');
if (!existsSync(keyFile)) { writeFileSync(keyFile, randomBytes(48).toString('base64')); chmodSync(keyFile, 0o400); }
const fresh = !existsSync(STATE);
const creds = fresh ? { admin: randomBytes(12).toString('hex'), app: randomBytes(12).toString('hex') } : JSON.parse(readFileSync(STATE, 'utf8')).creds;

for (const m of MEMBERS) startProxy(m);
const pids = [process.pid];
for (const m of MEMBERS) {
  const dir = join(DATA, `db${m.i}`);
  mkdirSync(dir, { recursive: true });
  const p = spawn(MONGOD, ['--replSet', 'm0', '--port', String(m.mongod), '--bind_ip', '127.0.0.1', '--dbpath', dir, '--keyFile', keyFile, '--maxConns', String(cfg['max-conns']), '--logpath', join(DATA, `mongod${m.i}.log`), '--wiredTigerCacheSizeGB', '0.25', '--setParameter', 'diagnosticDataCollectionEnabled=false'], { stdio: 'ignore', detached: true });
  p.unref(); pids.push(p.pid);
}
const shutdown = () => { for (const pid of pids.slice(1)) try { process.kill(pid, 'SIGTERM'); } catch {} process.exit(0); };
process.on('SIGINT', shutdown).on('SIGTERM', shutdown);

const direct = (port, auth) => new MongoClient(`mongodb://${auth ? `admin:${creds.admin}@` : ''}127.0.0.1:${port}/?directConnection=true${auth ? '&authSource=admin' : ''}`, { serverSelectionTimeoutMS: 30_000 });
async function waitUp(port) { for (let i = 0; i < 100; i++) { try { const c = direct(port, !fresh); await c.connect(); await c.db('admin').command({ ping: 1 }); await c.close(); return; } catch { await new Promise((r) => setTimeout(r, 300)); } } throw new Error(`mongod :${port} did not start`); }
for (const m of MEMBERS) await waitUp(m.mongod);

if (fresh) {
  const c = direct(MEMBERS[0].mongod, false); await c.connect();
  await c.db('admin').command({ replSetInitiate: { _id: 'm0', members: MEMBERS.map((m) => ({ _id: m.i, host: `127.0.0.1:${m.proxy}`, priority: m.i === 0 ? 2 : 1 })) } });
  for (let i = 0; i < 100; i++) { const h = await c.db('admin').command({ hello: 1 }); if (h.isWritablePrimary) break; await new Promise((r) => setTimeout(r, 300)); }
  await c.db('admin').command({ createUser: 'admin', pwd: creds.admin, roles: ['root'] });
  await c.close();
}
const admin = direct(MEMBERS[0].mongod, true); await admin.connect();
for (let i = 0; i < 100; i++) { const h = await admin.db('admin').command({ hello: 1 }); if (h.isWritablePrimary) break; await new Promise((r) => setTimeout(r, 300)); }
if (fresh) {
  await admin.db('mep_playground').command({ createUser: 'mep', pwd: creds.app, roles: [{ role: 'readWrite', db: 'mep_playground' }] });
  const items = admin.db('mep_playground').collection('items');
  const docs = Array.from({ length: cfg.docs }, (_, i) => ({ _id: i, n: i, team: i % 50, v: 'x'.repeat(256), at: new Date() }));
  for (let i = 0; i < docs.length; i += 1000) await items.insertMany(docs.slice(i, i + 1000));
  await items.createIndex({ team: 1, n: -1 });
}
// The app connects through the proxies (seed list = proxy ports, as the replica set advertises them).
const uri = `mongodb://mep:${creds.app}@${MEMBERS.map((m) => `127.0.0.1:${m.proxy}`).join(',')}/mep_playground?replicaSet=m0&authSource=mep_playground`;
writeFileSync(STATE, JSON.stringify({ uri, creds, pids, members: MEMBERS, statsPort: STATS_PORT, cfg }, null, 2), { mode: 0o600 });

// One long-lived direct client per member (no churn; each holds a constant few connections, part of the baseline).
const observers = [admin, ...(await Promise.all(MEMBERS.slice(1).map(async (m) => { const c = new MongoClient(`mongodb://admin:${creds.admin}@127.0.0.1:${m.mongod}/?directConnection=true&authSource=admin`, { maxPoolSize: 1, serverMonitoringMode: 'poll' }); await c.connect(); return c; })))];
// serverStatus straight from each mongod (bypasses the proxies, so it costs no app connection)
createHttp(async (req, res) => {
  try {
    const nodes = await Promise.all(MEMBERS.map(async (m) => {
      const s = await observers[m.i].db('admin').command({ serverStatus: 1, repl: 0, metrics: 0, locks: 0 });
      return { node: m.i, connections: s.connections, opcounters: s.opcounters };
    }));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ at: Date.now(), proxy: { ...stats, window: window.length }, nodes, cfg }));
  } catch (e) { res.statusCode = 500; res.end(String(e)); }
}).listen(STATS_PORT, '127.0.0.1');
console.log(`m0 up: 3 members (mongod ${MEMBERS.map((m) => m.mongod).join(',')}, proxies ${MEMBERS.map((m) => m.proxy).join(',')}), stats http://127.0.0.1:${STATS_PORT}`, JSON.stringify(cfg));

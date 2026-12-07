// Shared helpers for the benchmarks: flags, percentiles, environment capture, result files, tables,
// a real MongoDB from mongodb-memory-server, and a serverStatus sampler.
//
// Only Node.js built-ins here. The MongoDB pieces import the repo's devDependencies lazily, so
// bench/remote.mjs stays dependency-free.

import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import os from 'node:os';

export const BENCH_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_DIR = join(BENCH_DIR, '..');
export const RESULTS_DIR = join(BENCH_DIR, 'results');

/** node:util parseArgs with numeric coercion. `spec` maps flag → { type, default, short?, multiple? }. */
export function flags(spec, { allowPositionals = false } = {}) {
  const options = {};
  for (const [name, { type, short, multiple }] of Object.entries(spec)) {
    options[name] = { type: type === 'boolean' ? 'boolean' : 'string', ...(short ? { short } : {}), ...(multiple ? { multiple } : {}) };
  }
  options.help = { type: 'boolean', short: 'h' };
  const { values, positionals } = parseArgs({ options, allowPositionals, strict: true });
  const out = {};
  for (const [name, { type, default: fallback, multiple }] of Object.entries(spec)) {
    const raw = values[name];
    if (raw === undefined) {
      out[name] = fallback;
      continue;
    }
    if (type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`--${name} must be a number, got ${JSON.stringify(raw)}`);
      out[name] = value;
    } else if (type === 'list') {
      out[name] = String(raw)
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isFinite(n) && n >= 0);
    } else {
      out[name] = multiple ? [...raw] : raw;
    }
  }
  return { values: out, positionals, help: Boolean(values.help) };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Milliseconds since a process.hrtime.bigint() mark, as a float. */
export const msSince = (start) => Number(process.hrtime.bigint() - start) / 1e6;

/** Percentile (nearest rank) of a numeric array; sorts a copy. */
export function percentiles(values, ps = [50, 95, 99]) {
  const sorted = Float64Array.from(values).sort();
  const out = {};
  for (const p of ps) {
    if (sorted.length === 0) out[`p${p}`] = null;
    else out[`p${p}`] = round(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]);
  }
  out.min = sorted.length ? round(sorted[0]) : null;
  out.max = sorted.length ? round(sorted[sorted.length - 1]) : null;
  out.mean = sorted.length ? round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null;
  return out;
}

export const round = (n, digits = 2) => (n === null || n === undefined || !Number.isFinite(n) ? n : Math.round(n * 10 ** digits) / 10 ** digits);

/** The machine, runtime and code a result came from. */
export function environment(extra = {}) {
  const cpus = os.cpus();
  let commit = null;
  let dirty = null;
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: REPO_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch {
    // not a git checkout (for example an npm tarball)
  }
  return {
    node: process.version,
    os: `${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    cpuModel: cpus[0]?.model?.trim() ?? 'unknown',
    cpuCount: cpus.length,
    totalMemoryGiB: round(os.totalmem() / 2 ** 30, 1),
    loadAverage: os.loadavg().map((n) => round(n)),
    listenBacklog: listenBacklog(),
    ephemeralPorts: ephemeralPorts(),
    ci: Boolean(process.env.CI),
    gitCommit: commit,
    gitDirty: dirty,
    startedAt: new Date().toISOString(),
    ...extra,
  };
}

/** The kernel's cap on a listening socket's backlog: a connection storm beyond it is reset. */
function listenBacklog() {
  try {
    if (process.platform === 'darwin') return Number(execFileSync('sysctl', ['-n', 'kern.ipc.somaxconn'], { encoding: 'utf8' }).trim());
    if (process.platform === 'linux') return Number(readFileSync('/proc/sys/net/core/somaxconn', 'utf8').trim());
  } catch {
    // unknown
  }
  return null;
}

/** The local port range outgoing connections use, e.g. "49152-65535". */
function ephemeralPorts() {
  try {
    if (process.platform === 'darwin') {
      const [first, last] = ['net.inet.ip.portrange.first', 'net.inet.ip.portrange.last'].map((k) => execFileSync('sysctl', ['-n', k], { encoding: 'utf8' }).trim());
      return `${first}-${last}`;
    }
    if (process.platform === 'linux') return readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\s+/).join('-');
  } catch {
    // unknown
  }
  return null;
}

/**
 * TCP sockets in TIME_WAIT on this machine, or null where it cannot be read. A closed connection
 * keeps its local port in TIME_WAIT for 2 × MSL (30 s on macOS), so connecting per request can run
 * a machine out of ports.
 */
export function timeWaitSockets() {
  try {
    if (process.platform === 'darwin') return execFileSync('netstat', ['-an', '-p', 'tcp'], { encoding: 'utf8', maxBuffer: 64 * 2 ** 20 }).split('\n').filter((l) => l.includes('TIME_WAIT')).length;
    if (process.platform === 'linux') {
      let n = 0;
      for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
        try {
          n += readFileSync(file, 'utf8').split('\n').filter((l) => l.trim().split(/\s+/)[3] === '06').length;
        } catch {
          // no IPv6
        }
      }
      return n;
    }
  } catch {
    // unknown
  }
  return null;
}

/** Waits until fewer than `max` sockets are in TIME_WAIT (or `timeoutMs` passes). */
export async function waitForTimeWait(max = 1000, timeoutMs = 90_000) {
  const until = Date.now() + timeoutMs;
  let n = timeWaitSockets();
  while (n !== null && n >= max && Date.now() < until) {
    await sleep(1000);
    n = timeWaitSockets();
  }
  return n;
}

/** Writes bench/results/<name>-<timestamp>.json (or `outFile`) and returns the path. */
export function writeResult(name, data, outFile) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = outFile ?? join(RESULTS_DIR, `${name}-${stamp}.json`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
  return relative(process.cwd(), file) || file;
}

/** A fixed-width text table. `columns` is [{ key, label, align? }]. */
export function table(rows, columns) {
  const cell = (v) => (v === null || v === undefined ? '-' : String(v));
  const widths = columns.map((c) => Math.max(c.label.length, ...rows.map((r) => cell(r[c.key]).length)));
  const pad = (text, i) => (columns[i].align === 'left' ? text.padEnd(widths[i]) : text.padStart(widths[i]));
  const line = (values) => values.map((v, i) => pad(cell(v), i)).join('  ');
  return [line(columns.map((c) => c.label)), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map((r) => line(columns.map((c) => r[c.key])))].join('\n');
}

/** A Markdown table with the same column spec as table(). */
export function markdownTable(rows, columns) {
  const cell = (v) => (v === null || v === undefined ? '-' : String(v));
  const head = `| ${columns.map((c) => c.label).join(' | ')} |`;
  const rule = `|${columns.map((c) => (c.align === 'left' ? '---' : '---:')).join('|')}|`;
  return [head, rule, ...rows.map((r) => `| ${columns.map((c) => cell(r[c.key])).join(' | ')} |`)].join('\n');
}

/**
 * The pool host learns its Cloudflare location from https://www.cloudflare.com/cdn-cgi/trace the
 * first time it adds Server-Timing. Outside Cloudflare that is a pointless outbound request, so the
 * local benchmarks answer it in-process with a fixed code. Every other fetch is untouched.
 */
export function stubLocationLookup(code = 'LCL') {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    if (url.startsWith('https://www.cloudflare.com/cdn-cgi/trace')) return Promise.resolve(new Response(`colo=${code}\n`));
    return real(input, init);
  };
}

function packageVersion(name) {
  try {
    return JSON.parse(readFileSync(join(REPO_DIR, 'node_modules', name, 'package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/**
 * Starts a real mongod with mongodb-memory-server (downloads the binary on first use) and an
 * observer client that reads serverStatus. The observer's own sockets are part of the baseline.
 */
export async function startMongo() {
  const [{ MongoMemoryServer }, { MongoClient }] = await Promise.all([import('mongodb-memory-server'), import('mongodb')]);
  const server = await MongoMemoryServer.create();
  const uri = server.getUri();
  // One operation socket and one polling monitor, both opened now: the observer's footprint stays
  // constant, so the baseline does not move when a streaming monitor's RTT socket would appear.
  const observer = new MongoClient(uri, { appName: 'bench-observer', maxPoolSize: 1, serverMonitoringMode: 'poll' });
  await observer.connect();
  const admin = observer.db('admin');
  const build = await admin.command({ buildInfo: 1 });
  const status = await admin.command({ serverStatus: 1 });
  const driver = packageVersion('mongodb');
  const memoryServer = packageVersion('mongodb-memory-server');
  return {
    server,
    uri,
    observer,
    MongoClient,
    info: {
      mongodbServer: build.version,
      storageEngine: status.storageEngine?.name ?? null,
      topology: 'standalone mongod (mongodb-memory-server), 127.0.0.1, no TLS, no auth',
      mongodbDriver: driver,
      mongodbMemoryServer: memoryServer,
    },
    /** serverStatus().connections: { current, available, totalCreated, … } */
    connections: async () => (await admin.command({ serverStatus: 1 })).connections,
    async stop() {
      await observer.close();
      await server.stop();
    },
  };
}

/**
 * Samples serverStatus().connections.current every `everyMs` until stop(); returns the peak.
 * A sample that takes longer than the interval simply delays the next one.
 */
export function sampleConnections(mongo, everyMs = 100) {
  let peak = 0;
  let last = null;
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const c = await mongo.connections();
        last = c.current;
        if (c.current > peak) peak = c.current;
      } catch {
        // a sample can fail under extreme load; the next one tries again
      }
      await sleep(everyMs);
    }
  })();
  return {
    get last() {
      return last;
    },
    async stop() {
      running = false;
      await loop;
      return peak;
    },
  };
}

/** Waits until the server's open connections are back to `baseline` (or `timeoutMs` passes). */
export async function waitForConnections(mongo, baseline, timeoutMs = 15_000) {
  const until = Date.now() + timeoutMs;
  let current = (await mongo.connections()).current;
  while (current > baseline && Date.now() < until) {
    await sleep(100);
    current = (await mongo.connections()).current;
  }
  return current;
}

/** Parses a Server-Timing header into [{ name, dur?, desc? }]. */
export function parseServerTiming(value) {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const [name, ...params] = part.split(';').map((s) => s.trim());
      const entry = { name };
      for (const param of params) {
        const eq = param.indexOf('=');
        if (eq < 0) continue;
        const key = param.slice(0, eq).trim();
        let val = param.slice(eq + 1).trim();
        if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
        if (key === 'dur') entry.dur = Number(val);
        else if (key === 'desc') entry.desc = val;
      }
      return entry;
    });
}

export function printHelp(text) {
  process.stdout.write(`${text.trim()}\n`);
  process.exit(0);
}

// MEP stress: open-loop load generators in Durable Objects, inside Cloudflare.
//   mode 'http': GETs against a URL list with per-user bearer tokens (the EGL staging API)
//   mode 'mep' : read-only operations through mongo-edge-pool's db client to the pool Worker's objects
// Each run() is one load step for one generator; the local orchestrator merges the histograms.
import { DurableObject } from 'cloudflare:workers';
import { BSON } from 'bson';
import { mongoEdge } from '../../../dist/db/index.js';
import { readPoolConfig } from '../../../dist/index.js';
import { fnv1a } from '../../../dist/admission/router.js';

let ISOLATE = null; // random per isolate, set lazily (no randomness at global scope in Workers)
const isolateId = () => (ISOLATE ??= crypto.randomUUID().slice(0, 8));

const NB = 160; // log buckets, ×1.08 each from 1 ms (1.08^159 ≈ 2e5 ms)
const bucket = (ms) => (ms < 1 ? 0 : Math.min(NB - 1, Math.floor(Math.log(ms) / Math.log(1.08)) + 1));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseTiming(h) {
  const out = {};
  for (const part of (h ?? '').split(',')) {
    const [name, ...params] = part.trim().split(';');
    const dur = params.find((p) => p.trim().startsWith('dur='));
    if (name && dur) out[name.trim()] = Number(dur.trim().slice(4));
  }
  return out;
}

const clients = {}; // per isolate, per pool
let client = null;
function edge(env, ctx, opts) {
  if (opts.variant) {
    // E0/E1: one client per (variant, prefix, instrument), so a run's trace is only that run's.
    const key = `${opts.variant}|${opts.prefix}|${opts.instrument ? 1 : 0}`;
    client = clients[key] ??= mongoEdge({ pool: env[`FAKE_${opts.variant}`], uri: 'fake://db', ...readPoolConfig(env), size: opts.size, cells: 1, prefix: opts.prefix, instrument: !!opts.instrument, bson: BSON, location: 'apac', timeoutMs: opts.timeoutMs ?? 10_000, waitUntil: ctx.waitUntil.bind(ctx) });
    return client;
  }
  const fake = !!opts.fake;
  client = clients[fake] ??= mongoEdge({ pool: fake ? env.MONGO_POOL_FAKE : env.MONGO_POOL, uri: fake ? 'fake://db' : undefined, ...readPoolConfig(env), bson: BSON, location: 'apac', timeoutMs: opts.timeoutMs ?? 10_000, waitUntil: ctx.waitUntil.bind(ctx) });
  return client;
}

export class Gen extends DurableObject {
  async run(spec) {
    const { mode, rps, durationSec, timeoutMs = 15_000 } = spec;
    const hist = new Array(NB).fill(0);
    const out = { mode, rps, durationSec, sent: 0, done: 0, ok: 0, status: {}, errors: {}, routes: {}, maxInflight: 0, st: {}, colo: null, startLagMs: 0, drift: new Array(64).fill(0) };
    try { out.colo = (await (await fetch('https://cloudflare.com/cdn-cgi/trace')).text()).match(/colo=(\w+)/)?.[1] ?? null; } catch {}
    let inflight = 0;
    const pending = new Set();
    let op;
    if (mode === 'http') {
      const { base, paths, users } = spec.http;
      op = async (k) => {
        const p = paths[Math.floor(Math.random() * paths.length)];
        const u = users[k % users.length];
        const t = Date.now();
        const res = await fetch(base + p.path, { headers: { authorization: `Bearer ${u.token}`, 'x-device-id': u.device, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        await res.arrayBuffer();
        const timing = parseTiming(res.headers.get('server-timing'));
        for (const [n, v] of Object.entries(timing)) { const s = (out.st[n] ??= [0, 0]); s[0] += v; s[1] += 1; }
        let code = null;
        if (res.status >= 400) { code = res.headers.get('x-error-code') ?? null; }
        return { name: p.name, status: res.status, ms: Date.now() - t, code };
      };
    } else {
      const db = edge(this.env, this.ctx, spec).db(spec.mep.db);
      const ids = (spec.fake || spec.variant ? (this.fids ??= Array.from({ length: 5000 }, (_, i) => i)) : null) ?? (this.ids ??= (await db.collection('users').find({}, { projection: { _id: 1 } }).limit(1000).toArray()).map((d) => d._id));
      const teamIds = (spec.fake || spec.variant ? this.fids : null) ?? (this.teamIds ??= (await db.collection('teams').find({}, { projection: { _id: 1 } }).limit(700).toArray()).map((d) => d._id));
      const ops = [
        ['users.byId', spec.mep.mix.byId ?? 6, () => db.collection('users').findOne({ _id: ids[Math.floor(Math.random() * ids.length)] }, { projection: { password: 0 } })],
        ['teams.byId', spec.mep.mix.teamById ?? 3, () => db.collection('teams').findOne({ _id: teamIds[Math.floor(Math.random() * teamIds.length)] })],
        ['matches.page', spec.mep.mix.page ?? 2, () => db.collection('tournament_matches').find({}).sort({ _id: -1 }).skip(Math.floor(Math.random() * 500)).limit(20).toArray()],
        ['leaderboards.top', spec.mep.mix.top ?? 1, () => db.collection('leaderboards').find({}).limit(20).toArray()],
      ];
      const total = ops.reduce((s, o) => s + o[1], 0);
      op = async () => {
        let x = Math.random() * total;
        let chosen = ops[ops.length - 1];
        for (const o of ops) { x -= o[1]; if (x < 0) { chosen = o; break; } }
        const t = Date.now();
        await chosen[2]();
        return { name: chosen[0], status: 200, ms: Date.now() - t };
      };
    }
    const fire = (k) => {
      inflight += 1;
      if (inflight > out.maxInflight) out.maxInflight = inflight;
      const t = Date.now();
      const p = op(k).then(
        (r) => {
          hist[bucket(r.ms)] += 1;
          out.status[r.status] = (out.status[r.status] ?? 0) + 1;
          const route = (out.routes[r.name] ??= { n: 0, err: 0, sum: 0, max: 0 });
          route.n += 1; route.sum += r.ms; if (r.ms > route.max) route.max = r.ms;
          if (r.status < 400 || r.status === 404) out.ok += 1;
          else { route.err += 1; const key = `${r.status}${r.code ? ' ' + r.code : ''}`; out.errors[key] = (out.errors[key] ?? 0) + 1; }
        },
        (e) => {
          const ms = Date.now() - t;
          hist[bucket(ms)] += 1;
          const key = `${e?.name ?? 'Error'}: ${String(e?.message ?? e).slice(0, 120)}`;
          out.errors[key] = (out.errors[key] ?? 0) + 1;
        }
      ).finally(() => { inflight -= 1; out.done += 1; pending.delete(p); });
      pending.add(p);
    };
    const t0 = Date.now();
    const end = t0 + durationSec * 1000;
    for (;;) {
      const now = Date.now();
      if (now >= end) break;
      const due = Math.floor(((now - t0) * rps) / 1000);
      if (due - out.sent > out.startLagMs) out.startLagMs = due - out.sent; // backlog in requests (generator lag)
      while (out.sent < due) fire(out.sent++);
      const before = Date.now();
      await sleep(10);
      const drift = Date.now() - before - 10;
      out.drift[drift < 1 ? 0 : Math.min(63, Math.floor(Math.log(drift) / Math.log(1.25)) + 1)] += 1; // generator event-loop lag
    }
    await Promise.allSettled([...pending]);
    out.hist = hist;
    out.isolate = isolateId();
    if (mode === 'mep' && client) out.client = client.stats?.() ?? null;
    return out;
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get('x-bench-key') !== env.BENCH_KEY) return new Response('no', { status: 403 });
    const url = new URL(request.url);
    if (url.pathname === '/run') {
      const i = Number(url.searchParams.get('i') ?? 0);
      const spec = await request.json();
      const stub = env.GEN.get(env.GEN.idFromName(`gen-${spec.mode}-${i}`), { locationHint: spec.hint ?? 'apac' });
      return Response.json(await stub.run(spec));
    }
    if (url.pathname === '/objstats') {
      // Every object's stats for one run: names are `${prefix}-${fnv1a(uri)}-${i}` (one cell).
      const { variant, prefix, size } = await request.json();
      const ns = env[`FAKE_${variant}`];
      const cluster = fnv1a('fake://db').toString(36);
      const out = await Promise.all(Array.from({ length: size }, async (_, i) => {
        try { return { i, ...(await ns.get(ns.idFromName(`${prefix}-${cluster}-${i}`)).stats()) }; } catch (e) { return { i, error: String(e?.message ?? e) }; }
      }));
      return Response.json(out);
    }
    return new Response('not found', { status: 404 });
  },
};

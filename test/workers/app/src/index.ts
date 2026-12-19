// The end-to-end test app. Every route runs real queries through mongo-edge-pool/db inside workerd
// and returns a report of checks; scripts/test-workers.mjs calls the routes and asserts on them.
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON, ObjectId } from 'mongodb';
import { readPoolConfig, createPoolHost, createOverflowRouter, routeWithOverflow, busyResponse } from '../../../../dist/index.js';
import { defineMongoObject, mongoEdge, MongoEdgeError, MongoEdgeBusyError } from '../../../../dist/db/index.js';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, batch: { windowMs: 5, inserts: true } }) {
  /** A custom RPC method next to the pool's own. */
  async hello(): Promise<string> {
    return 'hello from the pool object';
  }

  /** Test hook: forget every open cursor, as a restart would. */
  async dropCursors(): Promise<number> {
    const cursors = (this as unknown as { cursors: Map<string, unknown> }).cursors;
    const n = cursors.size;
    cursors.clear();
    return n;
  }
}

/** The same pool without the driver's BSON injected, to see what a bundle does by default. */
export class MongoPoolNoBson extends defineMongoObject({ base: DurableObject, MongoClient }) {}

/**
 * For the load comparison: identical options, coordinated by its object 0. Bound under another
 * name than MONGO_POOL, so it says which binding is its own.
 */
export class MongoPoolCoord extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, binding: 'MONGO_POOL_COORD' }) {}

/** For the load comparison: no coordination at all (each object balances on its own replies). */
export class MongoPoolNoBoard extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, coordinator: false }) {}

/**
 * A pool host with no database: echoes the body it got and its declared length, so /route-body can see
 * what routeWithOverflow delivers through a real Durable Object stub. `x-echo-refuse: 1` answers busy.
 */
export class EchoHost extends DurableObject {
  host = createPoolHost({ open: async () => true, close: () => {}, maxInFlight: 4, timing: false });
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('x-echo-refuse') === '1') {
      await request.body?.cancel();
      return busyResponse({ active: 4, limit: 4 });
    }
    return this.host.serve(request, async () => Response.json({ body: await request.text(), length: request.headers.get('content-length') }));
  }
}

interface Env {
  ECHO_HOST: DurableObjectNamespace<EchoHost>;
  MONGO_POOL: DurableObjectNamespace<MongoPool>;
  MONGO_POOL_NOBSON: DurableObjectNamespace<MongoPoolNoBson>;
  MONGO_POOL_NOBOARD: DurableObjectNamespace<MongoPoolNoBoard>;
  MONGO_POOL_COORD: DurableObjectNamespace<MongoPoolCoord>;
  MONGODB_URI: string;
}

type Check = { name: string; ok: boolean; detail?: unknown };

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const run = url.searchParams.get('run') ?? `${Date.now()}`;
    const edge = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) });
    const db = edge.db('mep_e2e');
    const checks: Check[] = [];
    const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });

    try {
      switch (url.pathname) {
        case '/crud': {
          const items = db.collection<{ _id?: ObjectId; sku: string; qty: number; at?: Date; run: string }>('items');
          const at = new Date('2026-05-06T07:08:09Z');
          const { insertedId } = await items.insertOne({ sku: 'pen', qty: 3, at, run });
          check('insertOne returns an ObjectId (driver class)', insertedId instanceof ObjectId, String(insertedId));
          const doc = await items.findOne({ _id: insertedId as ObjectId });
          check('findOne by _id finds it', doc?.sku === 'pen');
          check('Date survives the trip', doc?.at instanceof Date && doc.at.getTime() === at.getTime());
          await items.insertMany([{ sku: 'ink', qty: 1, run }, { sku: 'cap', qty: 9, run }]);
          check('countDocuments', (await items.countDocuments({ run })) === 3);
          const sorted = await items.find({ run }, { sort: { qty: -1 }, projection: { _id: 0, sku: 1 } });
          check('find with sort and projection', sorted.map((d) => d.sku).join() === 'cap,pen,ink', sorted);
          const agg = await items.aggregate<{ total: number }>([{ $match: { run } }, { $group: { _id: null, total: { $sum: '$qty' } } }]);
          check('aggregate', agg[0]?.total === 13, agg);
          check('updateOne', (await items.updateOne({ run, sku: 'ink' }, { $inc: { qty: 4 } })).modifiedCount === 1);
          const after = await items.findOneAndUpdate({ run, sku: 'cap' }, { $set: { qty: 0 } }, { returnDocument: 'after' });
          check('findOneAndUpdate returns the document', after?.qty === 0, after);
          check('distinct', (await items.distinct<string>('sku', { run })).sort().join() === 'cap,ink,pen');
          check('deleteMany', (await items.deleteMany({ run, qty: { $lt: 1 } })).deletedCount === 1);
          try {
            await items.insertOne({ _id: insertedId as ObjectId, sku: 'dup', qty: 0, run });
            check('duplicate key is rejected', false);
          } catch (error) {
            check('duplicate key: MongoEdgeError with code 11000', error instanceof MongoEdgeError && error.code === 11000, (error as Error).message);
          }
          const results = await db.batch([db.call('items', 'countDocuments', { run }), db.call('items', 'findOne', { run, sku: 'ink' })]);
          check('batch: two calls in one round trip', results.length === 2 && results[0] === 2 && (results[1] as { qty: number }).qty === 5, results);
          break;
        }
        case '/concurrent': {
          const n = Number(url.searchParams.get('n') ?? 50);
          const items = db.collection<{ _id: string; n: number }>('lookup');
          await items.deleteMany({});
          await items.insertMany(Array.from({ length: 20 }, (_, i) => ({ _id: `k${i}`, n: i })));
          // Identical reads in parallel (consolidation) and _id lookups in parallel (batching).
          const same = await Promise.all(Array.from({ length: n }, () => items.countDocuments({ n: { $gte: 0 } })));
          check('identical parallel reads all answer', same.every((x) => x === 20), same.slice(0, 3));
          const byId = await Promise.all(Array.from({ length: 20 }, (_, i) => items.findOne({ _id: `k${i}` })));
          check('parallel _id lookups each get their own document', byId.every((d, i) => d?.n === i));
          const inserts = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => db.collection('coalesce').insertOne({ _id: `${run}-${i % 8}` })));
          check('coalesced inserts: duplicates fail alone', inserts.filter((s) => s.status === 'fulfilled').length === 8 && inserts.filter((s) => s.status === 'rejected').length === 2);
          const stats = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`mongo-${clusterId(env.MONGODB_URI)}-0`)).stats();
          check('pool object stats over RPC', Array.isArray(stats.clusters) && stats.clusters.length >= 1, stats.clusters[0] && { consolidated: stats.clusters[0].consolidated, batched: stats.clusters[0].batched, maxPoolSize: stats.clusters[0].maxPoolSize });
          const conn = stats.clusters[0]?.connections;
          // POOL_MAX_CONNECTIONS is set in wrangler.jsonc: elastic leases, and the driver's pool
          // events (connectionCreated / connectionClosed) must reach the object in workerd.
          check('elastic connections: sockets counted from driver events in workerd', conn?.elastic === true && typeof conn.open === 'number' && conn.open >= 1 && conn.limit >= 1, conn);
          break;
        }
        case '/rpc': {
          const hello = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName('custom')).hello();
          check('a custom RPC method on the pool class', hello === 'hello from the pool object');
          const warm = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName('warm')).warm(env.MONGODB_URI);
          check('warm() opens a connection', warm.ok === true, warm);
          break;
        }
        case '/nobson': {
          const plain = mongoEdge({ pool: env.MONGO_POOL_NOBSON, uri: env.MONGODB_URI }).db('mep_e2e').collection('nobson');
          const { insertedId } = await plain.insertOne({ run });
          const doc = await plain.findOne({ _id: insertedId });
          check('without bson injection, a round trip still works', doc !== null);
          check('without bson injection, ObjectId is the driver class in a bundle', insertedId instanceof ObjectId, (insertedId as object)?.constructor?.name);
          break;
        }
        case '/busy': {
          // A one-object pool that admits one request at a time: parallel writes must overflow or be refused, never run twice.
          const tiny = mongoEdge({ pool: env.MONGO_POOL, uri: `${env.MONGODB_URI}${env.MONGODB_URI.includes('?') ? '&' : '?'}appName=tiny`, bson: BSON, size: 1, retryBudget: { ratio: 0, minPerSecond: 0, maxTokens: 1 } });
          const coll = tiny.db('mep_e2e').collection('busy');
          await coll.deleteMany({});
          const settled = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => coll.insertOne({ i })));
          const ok = settled.filter((s) => s.status === 'fulfilled').length;
          const busy = settled.filter((s) => s.status === 'rejected' && s.reason instanceof MongoEdgeBusyError).length;
          const count = await coll.countDocuments({});
          check('every write either ran once or was refused as busy', ok + busy === 30 && count === ok, { ok, busy, count });
          break;
        }
        case '/cursor': {
          const rows = db.collection<{ i: number; run: string }>('stream');
          await rows.insertMany(Array.from({ length: 1050 }, (_, i) => ({ i, run })));
          let seen = 0;
          let inOrder = true;
          for await (const doc of rows.find({ run }).sort({ i: 1 }).batchSize(100)) {
            if (doc.i !== seen) inOrder = false;
            seen += 1;
          }
          check('for await streams 1,050 documents in pages, in order', seen === 1050 && inOrder, { seen });
          let early = 0;
          for await (const doc of rows.find({ run }).batchSize(10)) {
            early += 1;
            if (doc.i >= 14) break;
          }
          check('break stops early', early === 15, early);
          const chained = await rows.find({ run }).sort({ i: -1 }).skip(1).limit(2).project<{ i: number }>({ _id: 0, i: 1 });
          check('chained sort, skip, limit, project', chained.map((d) => d.i).join() === '1048,1047', chained);
          const one = rows.find({ run }).sort({ i: 1 });
          const first = await one.next();
          await one.close(); // like the driver: close a cursor you stop reading
          check('next() returns the first document', first?.i === 0);
          await new Promise((r) => setTimeout(r, 50));
          const stats = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`mongo-${clusterId(env.MONGODB_URI)}-0`)).stats();
          check('no server cursor left open', stats.clusters.every((c) => c.cursors === 0), stats.clusters.map((c) => c.cursors));
          break;
        }
        case '/tx': {
          const acc = db.collection<{ _id: string; bal: number }>(`acc_${run}`);
          await acc.insertMany([{ _id: 'alice', bal: 100 }, { _id: 'bob', bal: 0 }]);
          await db.transaction(async (tx) => {
            const a = tx.collection<{ _id: string; bal: number }>(`acc_${run}`);
            const from = await a.findOne({ _id: 'alice' });
            if (!from || from.bal < 30) throw new Error('insufficient');
            await a.updateOne({ _id: 'alice' }, { $inc: { bal: -30 } });
            await a.updateOne({ _id: 'bob' }, { $inc: { bal: 30 } });
          });
          const bal = (await acc.find({}).sort({ _id: 1 })).map((d) => d.bal);
          check('transaction commits both writes', bal.join() === '70,30', bal);
          try {
            await db.transaction(async (tx) => {
              await tx.collection(`acc_${run}`).updateOne({ _id: 'alice' }, { $inc: { bal: -70 } });
              throw new Error('abort me');
            });
          } catch {
            // expected
          }
          check('a thrown callback aborts: nothing applied', (await acc.findOne({ _id: 'alice' }))?.bal === 70);
          const counter = db.collection<{ _id: number; n: number }>(`ctr_${run}`);
          await counter.insertOne({ _id: 1, n: 0 });
          await Promise.all(
            Array.from({ length: 20 }, () =>
              db.transaction(
                async (tx) => {
                  const c = tx.collection<{ _id: number; n: number }>(`ctr_${run}`);
                  const cur = await c.findOne({ _id: 1 });
                  await c.updateOne({ _id: 1 }, { $set: { n: (cur?.n ?? 0) + 1 } });
                },
                { maxRetries: 50 }
              )
            )
          );
          const n = (await counter.findOne({ _id: 1 }))?.n;
          check('20 concurrent read-modify-write transactions: none lost', n === 20, { n, txRetries: edge.stats().counters.txRetries });
          break;
        }
        case '/idem': {
          const orders = db.collection(`orders_${run}`);
          const results = await Promise.all(Array.from({ length: 20 }, () => orders.insertOne({ item: 'pen' }, { idempotencyKey: `order-${run}` })));
          const ids = new Set(results.map((r) => String(r.insertedId)));
          check('20 simultaneous sends with one key: one document', (await orders.countDocuments({})) === 1 && ids.size === 1, { ids: ids.size });
          break;
        }
        case '/dynamic': {
          check('db.command ping', (await db.command({ ping: 1 }))['ok'] === 1);
          const name = `dyn_${run}`;
          await db.createCollection(name);
          const c = db.collection(name);
          check('createIndex', (await c.createIndex({ sku: 1 }, { unique: true })) === 'sku_1');
          check('listIndexes', (await c.listIndexes()).length === 2);
          check('an untyped method by name (isCapped)', (await c.run<boolean>('isCapped')) === false);
          const names = (await db.listCollections({ name }, { nameOnly: true })).map((x) => x['name']);
          check('listCollections', names.join() === name, names);
          check('dropCollection', (await db.dropCollection(name)) === true);
          try {
            await c.run('watch');
            check('watch is refused', false);
          } catch (error) {
            check('watch is refused with a clear message', /change streams/.test((error as Error).message));
          }
          break;
        }
        case '/coordinator': {
          const before = edge.stats().counters;
          const items = db.collection('coord');
          for (let round = 0; round < 3; round += 1) {
            await Promise.all(Array.from({ length: 150 }, (_, i) => items.countDocuments({ i })));
            await new Promise((r) => setTimeout(r, 1100));
          }
          const base = `mongo-${clusterId(env.MONGODB_URI)}`;
          const zero = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`${base}-0`)).stats();
          const objects = zero.pool?.objects ?? [];
          check('object 0 hosts the pool table, a row per active object', objects.length >= 1 && objects.every((r) => r.pool === base), objects.map((r) => ({ slot: r.slot, active: r.active, limit: r.limit, colo: r.colo })));
          const others = await Promise.all([1, 2].map((i) => env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`${base}-${i}`)).stats()));
          const degraded = [zero, ...others].flatMap((s) => s.clusters.map((c) => c.coordinator)).filter((c) => !c || c.degraded);
          check('no object is degraded: each reached object 0 through its own binding', degraded.length === 0, degraded);
          const names = (await db.listCollections({}, { nameOnly: true })).map((c) => (c as { name: string }).name);
          check('coordination writes nothing to MongoDB (no mep_pool collection)', !names.includes('mep_pool'), names);
          const after = edge.stats().counters;
          check('450 calls: no errors, no refusals', after.errors === before.errors && after.busy === before.busy, { errors: after.errors - before.errors, busy: after.busy - before.busy, waits: after.waits - before.waits });
          break;
        }
        case '/limits': {
          // Deadline: a slow read stops on the server.
          const slow = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, timeoutMs: 300 }).db('mep_e2e').collection(`slow_${run}`);
          // Seed through the normal client: the 300 ms deadline is for the slow read only (a cold
          // connection on a CI runner can take longer than that for the insert).
          await db.collection(`slow_${run}`).insertMany(Array.from({ length: 40 }, (_, i) => ({ i })));
          const t0 = Date.now();
          let timedOut = false;
          try {
            await slow.find({ $where: 'sleep(50) || true' }).toArray();
          } catch (error) {
            timedOut = (error as Error).name === 'MongoEdgeTimeoutError' || (error as MongoEdgeError).codeName === 'MaxTimeMSExpired';
          }
          check('a slow read times out near its deadline', timedOut && Date.now() - t0 < 1500, { ms: Date.now() - t0 });
          // Admin lane: served while user calls fill the pool.
          const users = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, size: 1, timeoutMs: 20_000 }).db('mep_e2e').collection(`slow_${run}`);
          const admin = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, size: 1, lane: 'admin' }).db('mep_e2e');
          const flood = Promise.allSettled(Array.from({ length: 90 }, () => users.find({ $where: 'sleep(2) || true' }).limit(5).toArray()));
          await new Promise((r) => setTimeout(r, 50));
          const ta = Date.now();
          const pong = await admin.command({ ping: 1 });
          check('an admin call is served while user calls fill the object', pong['ok'] === 1, { ms: Date.now() - ta });
          await flood;
          // Resume: a stream sorted by _id survives its cursor being dropped.
          const rows = db.collection<{ _id: number }>(`resume_${run}`);
          await rows.insertMany(Array.from({ length: 60 }, (_, i) => ({ _id: i })));
          const seen: number[] = [];
          for await (const doc of rows.find({}).sort({ _id: 1 }).batchSize(10)) {
            seen.push(doc._id);
            if (seen.length === 15) {
              for (let i = 0; i < 3; i += 1) await env.MONGO_POOL.get(env.MONGO_POOL.idFromName(`mongo-${clusterId(env.MONGODB_URI)}-${i}`)).dropCursors();
            }
          }
          check('a stream sorted by _id resumes after its cursor is lost', seen.length === 60 && seen.every((v, i) => v === i), { n: seen.length });
          // Idempotency inside a transaction.
          const once = () => db.transaction(async (tx) => tx.collection(`keyed_${run}`).insertOne({ a: 1 }, { idempotencyKey: `k-${run}` }));
          await once();
          await once();
          check('a keyed write in a transaction runs once', (await db.collection(`keyed_${run}`).countDocuments({})) === 1);
          break;
        }
        case '/route-body': {
          // #17: a body built from a string has no content-length in workerd; it must still be replayable.
          const raw = 'héllo wörld';
          const bytes = new TextEncoder().encode(raw).length;
          const plain = new Request(`https://echo/x?run=${run}`, { method: 'POST', body: raw });
          check('workerd declares no length for a string body (the case #17 is about)', plain.headers.get('content-length') === null, plain.headers.get('content-length'));
          const router = createOverflowRouter({ size: 2 });
          const stub = (i: number) => env.ECHO_HOST.get(env.ECHO_HOST.idFromName(`echo-${run}-${i}`));
          // Object 0 refuses (busy, nothing ran); the router must replay the same body on object 1.
          const refusing = (i: number) => ({ fetch: (r: Request) => stub(i).fetch(i === 0 ? new Request(r, { headers: { ...Object.fromEntries(r.headers), 'x-echo-refuse': '1' } }) : r) });
          const res = await routeWithOverflow(plain, { router, stub: refusing });
          const echoed = (await res.json()) as { body: string; length: string | null };
          check('a refused string body moves to the second object, whole', res.status === 200 && echoed.body === raw, echoed);
          check('it arrives with its byte length declared', echoed.length === String(bytes), echoed.length);
          check('Server-Timing records the overflow', /overflow;desc="2"/.test(res.headers.get('server-timing') ?? ''), res.headers.get('server-timing'));
          const parts = ['abc', 'def', 'ghi'];
          const stream = new ReadableStream<Uint8Array>({ pull(c) { const next = parts.shift(); if (next) c.enqueue(new TextEncoder().encode(next)); else c.close(); } });
          const big = await routeWithOverflow(new Request(`https://echo/y?run=${run}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit), { router: createOverflowRouter({ size: 2 }), stub, maxBufferBytes: 4 });
          const bigEchoed = (await big.json()) as { body: string };
          check('a body over maxBufferBytes with no length streams to one object, nothing lost', big.status === 200 && bigEchoed.body === 'abcdefghi', bigEchoed);
          break;
        }
        case '/auto': {
          const auto = mongoEdge({ pool: env.MONGO_POOL, uri: `${env.MONGODB_URI}${env.MONGODB_URI.includes('?') ? '&' : '?'}appName=auto`, bson: BSON, location: 'auto', waitUntil: (p) => ctx.waitUntil(p) });
          const hint = await auto.placement();
          check('location auto measures and picks a region', typeof hint === 'string' && hint.length > 0, hint);
          check('queries work after placement', (await auto.db('mep_e2e').command({ ping: 1 }))['ok'] === 1);
          break;
        }
        case '/load': {
          // Mixed load from one invocation; the harness runs several at once. Reports per-call latency.
          const n = Number(url.searchParams.get('n') ?? 100);
          const mode = url.searchParams.get('board');
          const pool = mode === 'off' ? env.MONGO_POOL_NOBOARD : env.MONGO_POOL_COORD;
          const e = mongoEdge({ pool, uri: env.MONGODB_URI, bson: BSON, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) });
          const c = e.db('mep_e2e').collection('load');
          const lat: number[] = [];
          let busy = 0;
          let errors = 0;
          await Promise.all(
            Array.from({ length: n }, async (_, i) => {
              const t = performance.now();
              try {
                if (i % 4 === 0) await c.insertOne({ i, run });
                else await c.find({ run, i: { $lt: 50 } }).limit(10);
                lat.push(performance.now() - t);
              } catch (error) {
                if (error instanceof MongoEdgeBusyError) busy += 1;
                else errors += 1;
              }
            })
          );
          return Response.json({ ok: errors === 0, lat, busy, errors, counters: e.stats().counters, checks: [] });
        }
        default:
          return new Response('routes: /crud /concurrent /rpc /nobson /busy /cursor /tx /idem /dynamic /coordinator /limits /route-body /auto /load', { status: 404 });
      }
    } catch (error) {
      check('route threw', false, { name: (error as Error)?.name, message: (error as Error)?.message, stack: (error as Error)?.stack?.split('\n').slice(0, 4) });
    }
    return Response.json({ ok: checks.every((c) => c.ok), checks });
  },
} satisfies ExportedHandler<Env>;

/** The same fingerprint mongoEdge uses to name objects (fnv1a, base 36). */
function clusterId(uri: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < uri.length; i += 1) {
    h ^= uri.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

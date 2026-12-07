// The end-to-end test app. Every route runs real queries through mongo-edge-pool/db inside workerd
// and returns a report of checks; scripts/test-workers.mjs calls the routes and asserts on them.
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON, ObjectId } from 'mongodb';
import { readPoolConfig } from '../../../../dist/index.js';
import { defineMongoObject, mongoEdge, MongoEdgeError, MongoEdgeBusyError } from '../../../../dist/db/index.js';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, batch: { windowMs: 5, inserts: true } }) {
  /** A custom RPC method next to the pool's own. */
  async hello(): Promise<string> {
    return 'hello from the pool object';
  }
}

/** The same pool without the driver's BSON injected, to see what a bundle does by default. */
export class MongoPoolNoBson extends defineMongoObject({ base: DurableObject, MongoClient }) {}

interface Env {
  MONGO_POOL: DurableObjectNamespace<MongoPool>;
  MONGO_POOL_NOBSON: DurableObjectNamespace<MongoPoolNoBson>;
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
        default:
          return new Response('routes: /crud /concurrent /rpc /nobson /busy', { status: 404 });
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

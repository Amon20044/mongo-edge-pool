// Compile-only checks (npm run typecheck): the documented usage type-checks against the published
// declarations in dist/, under strict settings a user might have (exactOptionalPropertyTypes,
// noUncheckedIndexedAccess).
import { createPool, createPoolHost, readPoolConfig, edgeClientOptions, type PoolHost } from 'mongo-edge-pool';
import { Gate, OverloadError, createLeaseCoordinator, LeaseClient, type LeaseCoordinatorStub } from 'mongo-edge-pool/admission';

interface AdminApi {
  fetch(request: Request): Promise<Response>;
  ping(): Promise<string>;
}

interface Env {
  POOL: DurableObjectNamespace;
  ADMIN: DurableObjectNamespace<AdminApi & Rpc.DurableObjectBranded>;
  MONGODB_URI: string;
}

interface FakeClient {
  db(name: string): { collection(name: string): { countDocuments(): Promise<number> } };
  close(): Promise<void>;
}
declare function connect(uri: string, options: ReturnType<typeof edgeClientOptions>): Promise<FakeClient>;

// The Durable Object side: one host per Durable Object instance (call this from a class field).
export function hostFor(env: Env): PoolHost<FakeClient> {
  const host = createPoolHost<FakeClient>({
    open: () => connect(env.MONGODB_URI, edgeClientOptions({ appName: 'shop', maxPoolSize: 4 })),
    close: (client) => client.close(),
    ...readPoolConfig(env),
    busyBody: ({ active, limit }) => ({ error: 'busy', active, limit }),
  });
  return host;
}

export async function objectFetch(env: Env, request: Request): Promise<Response> {
  return hostFor(env).serve(request, async (client) => Response.json({ items: await client.db('shop').collection('items').countDocuments() }));
}

// The Worker side: readPoolConfig's result passes straight into createPool.
export async function workerFetch(request: Request, env: Env): Promise<Response> {
  const pool = createPool(env.POOL, readPoolConfig(env));
  if (new URL(request.url).pathname.startsWith('/admin')) return pool.strip(await pool.object('admin').fetch(request));
  return pool.fetch(request);
}

// The namespace's stub type flows through, so RPC methods stay typed.
export async function adminPing(env: Env): Promise<string> {
  const admin = createPool(env.ADMIN, { size: 1 });
  return admin.object('admin').ping();
}

const edge = edgeClientOptions();
export const poolSize: number = edge.maxPoolSize;

// Admission.
const gate = new Gate({ limit: { initial: 4, min: 1, max: 8 }, opsPerSec: 100 });
export const guarded = (fn: () => Promise<number>): Promise<number> =>
  gate.run('user', fn).catch((error: unknown) => {
    if (error instanceof OverloadError) return -error.retryAfterMs;
    throw error;
  });

// The coordinator accepts Cloudflare's DurableObject base class.
declare abstract class DurableObjectBase {
  constructor(ctx: DurableObjectState, env: unknown);
}
export const DbCoordinator = createLeaseCoordinator({ base: DurableObjectBase, budget: 40, ttlMs: 30000, maxBlock: 8 });
declare const coordinator: LeaseCoordinatorStub;
export const lease = new LeaseClient({ coordinator, executor: 'pool-0', want: 8, gate });

// ── mongo-edge-pool/db: the dependency-injected client ──────────────────────────────────────────
import { DurableObject } from 'cloudflare:workers';
import { mongoEdge, defineMongoObject, defineMongoCoordinator, bsonBinaryCodec, MongoEdgeBusyError, type MongoClientLike, type MongoObject, type MongoObjectStats, type EdgeCursor, type CoordinatorStats } from 'mongo-edge-pool/db';

declare class AnyMongoClient implements MongoClientLike {
  constructor(uri: string, options?: Record<string, unknown>);
  connect(): Promise<this>;
  close(): Promise<void>;
  db(name: string): { collection(name: string): Record<string, unknown> };
}

// Durable Object side: everything injected, declared as a real class (custom RPC methods allowed).
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient: AnyMongoClient, batch: { windowMs: 2 } }) {
  async ping(): Promise<string> {
    return 'pong';
  }
}
export type MongoPoolInstance = MongoObject;
// Pool coordination options: a budget granted by pool-0, and the class's own binding name.
export class OrdersPool extends defineMongoObject({ base: DurableObject, MongoClient: AnyMongoClient, coordinator: { budget: 60, leaseTtlMs: 30000 }, binding: 'ORDERS_POOL' }) {}
export class QuietPool extends defineMongoObject({ base: DurableObject, MongoClient: AnyMongoClient, coordinator: false }) {}
// 2.0 code keeps building: the deprecated standalone coordinator and a binding-name string.
export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject, budget: 60 }) {}
export class LegacyPool extends defineMongoObject({ base: DurableObject, MongoClient: AnyMongoClient, coordinator: 'MONGO_COORDINATOR' }) {}

interface DbEnv {
  MONGO_POOL: DurableObjectNamespace<MongoPool>; // typed binding: the class keeps the DurableObject brand
  UNTYPED_POOL: DurableObjectNamespace; // an untyped binding works too
  MONGO_COORDINATOR: DurableObjectNamespace<MongoCoordinator>;
  MONGODB_URI: string;
}

interface Item {
  _id: string;
  sku: string;
  qty: number;
}

// Worker side: one line to create the db, then driver-shaped calls with typed results.
export async function handler(env: DbEnv, ctx: ExecutionContext): Promise<Response> {
  const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) }).db('shop');
  const items = db.collection<Item>('items');
  const one: Item | null = await items.findOne({ sku: 'pen' });
  const pong: string = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName('x')).ping();
  void pong;
  void mongoEdge({ pool: env.UNTYPED_POOL }).db('shop');
  const many: Item[] = await items.find({ qty: { $gt: 0 } }, { limit: 20, sort: { qty: -1 } });
  const cursor: EdgeCursor<Item> = items.find({}).sort({ qty: -1 }).skip(10).limit(5);
  const page: Item[] = await cursor;
  const names: string[] = await items.find({}).map((i) => i.sku).toArray();
  const first: Item | null = await items.find({}).next();
  for await (const it of items.find({}).batchSize(50)) void (it satisfies Item);
  const moved: number = await db.transaction(async (tx) => {
    const t = tx.collection<Item>('items');
    const pen = await t.findOne({ _id: 'pen' });
    await t.updateOne({ _id: 'pen' }, { $inc: { qty: -1 } });
    return pen?.qty ?? 0;
  }, { maxRetries: 5 });
  await items.insertOne({ sku: 'cap', qty: 1 }, { idempotencyKey: 'req-1' });
  const ping = await db.command({ ping: 1 });
  const capped: boolean = await items.run<boolean>('isCapped');
  const stats: CoordinatorStats = await env.MONGO_COORDINATOR.get(env.MONGO_COORDINATOR.idFromName('x')).stats();
  const zero: MongoObjectStats = await env.MONGO_POOL.get(env.MONGO_POOL.idFromName('mongo-env-0')).stats();
  const granted: number | undefined = zero.pool?.granted;
  void granted;
  void [page, names, first, moved, ping, capped, stats, bsonBinaryCodec];
  const n: number = await items.countDocuments();
  await items.updateOne({ _id: 'pen' }, { $inc: { qty: -1 } });
  const results: unknown[] = await db.batch([db.call('orders', 'insertOne', { sku: 'pen' }), db.call('items', 'updateOne', { _id: 'pen' }, { $inc: { qty: -1 } })], { transaction: true });
  try {
    return Response.json({ one, many, n, results });
  } catch (error) {
    if (error instanceof MongoEdgeBusyError) return new Response('busy', { status: 503, headers: { 'retry-after': String(Math.ceil(error.retryAfterMs / 1000)) } });
    throw error;
  }
}

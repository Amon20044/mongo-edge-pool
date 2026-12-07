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

// The Durable Object side.
let host: PoolHost<FakeClient> | undefined;
export function hostFor(env: Env): PoolHost<FakeClient> {
  host ??= createPoolHost<FakeClient>({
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

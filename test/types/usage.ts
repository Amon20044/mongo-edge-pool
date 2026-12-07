// Compile-only check (npm run typecheck): the README's usage type-checks against types/*.d.ts.
import { createPool, createPoolHost, readPoolConfig, edgeClientOptions, type PoolHost } from 'mongo-edge-pool';
import { Gate, OverloadError } from 'mongo-edge-pool/admission';

interface Env {
  POOL: DurableObjectNamespace;
  MONGODB_URI: string;
}

interface FakeClient {
  db(name: string): { collection(name: string): { countDocuments(): Promise<number> } };
  close(): Promise<void>;
}
declare function connect(uri: string, options: ReturnType<typeof edgeClientOptions>): Promise<FakeClient>;

let host: PoolHost<FakeClient> | undefined;
export function hostFor(env: Env): PoolHost<FakeClient> {
  const config = readPoolConfig(env as unknown as Record<string, unknown>);
  host ??= createPoolHost<FakeClient>({
    open: () => connect(env.MONGODB_URI, edgeClientOptions({ appName: 'shop', maxPoolSize: 4 })),
    close: (client) => client.close(),
    idleMs: config.idleMs,
    maxInFlight: config.maxInFlight,
    busyBody: ({ active, limit }) => ({ error: 'busy', active, limit }),
  });
  return host;
}

export async function objectFetch(env: Env, request: Request): Promise<Response> {
  return hostFor(env).serve(request, async (client) => Response.json({ items: await client.db('shop').collection('items').countDocuments() }));
}

export async function workerFetch(request: Request, env: Env): Promise<Response> {
  const pool = createPool(env.POOL, { size: 4, location: 'weur' });
  if (new URL(request.url).pathname.startsWith('/admin')) return pool.strip(await pool.object('admin').fetch(request));
  return pool.fetch(request);
}

const gate = new Gate({ limit: { initial: 4, min: 1, max: 8 }, opsPerSec: 100 });
export const guarded = (fn: () => Promise<number>) =>
  gate.run('user', fn).catch((error: unknown) => {
    if (error instanceof OverloadError) return -error.retryAfterMs;
    throw error;
  });

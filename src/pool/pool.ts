// The Worker side: route requests to a pool of Durable Objects with progressive overflow.
//
//   Worker ─► pool-0 (always first) ─busy?─► pool-1 ─busy?─► … up to `size`
//          ─► named objects outside the pool (an admin lane, a single writer)

import { createOverflowRouter, routeWithOverflow, stripPoolHeaders, type FetchTarget, type OverflowRouter } from './router.js';

/**
 * The parts of a Durable Object namespace binding the pool uses. A `DurableObjectNamespace` from
 * `@cloudflare/workers-types` or from `wrangler types` fits it, and so does a test double. The stub
 * type flows through, so RPC methods on `pool.object('admin')` keep their types.
 */
export interface NamespaceLike<Stub = FetchTarget> {
  idFromName(name: string): unknown;
  get(id: never, options?: { locationHint?: string }): Stub;
}

/** The stub type a namespace returns. */
export type StubOf<N extends NamespaceLike<unknown>> = ReturnType<N['get']>;

export interface CreatePoolOptions {
  /** Most objects that may wake (the pool ceiling). Default 4. */
  size?: number | undefined;
  /** Target requests per second per object. Pair with reportRps on the host. */
  objectMaxRps?: number | undefined;
  /** Total attempts including the final queueable one. Maximum 2. */
  maxAttempts?: number | undefined;
  /** Load (active/limit) at which the router starts skipping an object. Default 0.85. */
  busyRatio?: number | undefined;
  /** How long a busy hint is trusted, in ms. Default 2000. */
  hintTtlMs?: number | undefined;
  /** Location hint for new objects; put them near your MongoDB region, for example 'weur'. */
  location?: string | undefined;
  /** Object names are `${prefix}-0`, `${prefix}-1`, … Default 'pool'. */
  prefix?: string | undefined;
  /** When every object tried is full, wait in one object's queue instead of answering 503. Default true. */
  waitWhenFull?: boolean | undefined;
  /** How long a request may wait for a slot, in ms. Default 10000. */
  waitMs?: number | undefined;
  /** Bodies up to this size are buffered for a retry; larger ones stream to one object. Default 1 MiB. */
  maxBufferBytes?: number | undefined;
}

export interface WarmResult {
  index: number;
  status: number;
  ms: number;
  error?: string;
}

export interface Pool<Stub extends FetchTarget = FetchTarget> {
  readonly size: number;
  /** Routes a request into the pool: pool-0 first, the next object only while lower ones are busy. */
  fetch(request: Request): Promise<Response>;
  /** A named object outside the pool. Its responses should still go through `strip()`. */
  object(name: string): Stub;
  /** The stub of pool object `index` (RPC, warm-up). */
  stub(index: number): Stub;
  /** Removes the pool's internal headers (for responses from `object()`). */
  strip(response: Response): Response;
  /**
   * Wakes every pool object and opens its connection, for example before a known traffic spike.
   * @param url  a URL your objects answer cheaply. Default 'https://pool.internal/health'.
   */
  warm(url?: string): Promise<WarmResult[]>;
}

const routers = new WeakMap<object, { key: string; router: OverflowRouter }>(); // namespace binding → router state, one per isolate

/**
 * Creates the Worker-side pool over a Durable Object namespace binding.
 *
 * Cheap to call on every request: the routing state is kept per isolate and per binding, so
 * `createPool(env.POOL, readPoolConfig(env)).fetch(request)` is the intended use.
 *
 * ```ts
 * export default {
 *   fetch: (request, env) => createPool(env.POOL, readPoolConfig(env)).fetch(request),
 * };
 * ```
 */
export function createPool<N extends NamespaceLike<FetchTarget>>(namespace: N, { size = 4, objectMaxRps, maxAttempts = 2, busyRatio = 0.85, hintTtlMs = 2000, location, prefix = 'pool', waitWhenFull = true, waitMs = 10_000, maxBufferBytes = 1024 * 1024 }: CreatePoolOptions = {}): Pool<StubOf<N> & FetchTarget> {
  if (!namespace || typeof namespace.idFromName !== 'function') throw new TypeError('createPool needs a Durable Object namespace binding');
  // Keep one bounded cache entry per namespace. A different pool must not inherit
  // the last pool's refusal hints, rate target or retry budget.
  const key = JSON.stringify([prefix, size, busyRatio, hintTtlMs, objectMaxRps]);
  const previous = routers.get(namespace);
  const routing = previous?.key === key ? previous.router : createOverflowRouter({ size, busyRatio, hintTtlMs, objectMaxRps });
  if (previous?.key !== key) routers.set(namespace, { key, router: routing });
  // 'auto' is a db-client feature: the HTTP pool lets Cloudflare place objects instead.
  const options = location && location !== 'auto' ? { locationHint: location } : undefined;
  const byName = (name: string): StubOf<N> & FetchTarget => namespace.get(namespace.idFromName(name) as never, options) as StubOf<N> & FetchTarget;
  const stub = (index: number): StubOf<N> & FetchTarget => byName(`${prefix}-${index}`);

  return {
    size,
    fetch: (request) => routeWithOverflow(request, { router: routing, stub, maxAttempts: Math.min(maxAttempts, size), waitWhenFull, waitMs, maxBufferBytes, label: (i) => `${prefix}-${i}` }),
    object: byName,
    stub,
    strip: stripPoolHeaders,
    async warm(url = 'https://pool.internal/health') {
      return Promise.all(
        Array.from({ length: size }, async (_, index): Promise<WarmResult> => {
          const started = Date.now();
          try {
            const response = await stub(index).fetch(new Request(url));
            await response.body?.cancel();
            return { index, status: response.status, ms: Date.now() - started };
          } catch (error) {
            return { index, status: 0, ms: Date.now() - started, error: String((error as Error)?.message ?? error) };
          }
        })
      );
    },
  };
}

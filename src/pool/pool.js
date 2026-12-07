// The Worker side: route requests to a pool of Durable Objects with progressive overflow.
//
//   Worker ─► pool-0 (always first) ─busy?─► pool-1 ─busy?─► … up to `size`
//          ─► named objects outside the pool (an admin lane, a single writer)

import { createOverflowRouter, routeWithOverflow, stripPoolHeaders } from './router.js';

const routers = new WeakMap(); // namespace binding → router state, one per isolate

/**
 * @param {DurableObjectNamespace} namespace  the Durable Object binding (e.g. env.POOL)
 * @param {object} [options]
 * @param {number} [options.size=4]            most objects that may wake
 * @param {number} [options.maxAttempts=2]     objects one request may try
 * @param {number} [options.busyRatio=0.85]
 * @param {number} [options.hintTtlMs=2000]
 * @param {string} [options.location]          location hint for new objects (near your MongoDB)
 * @param {string} [options.prefix='pool']     object names: `${prefix}-0`, `${prefix}-1`, …
 */
export function createPool(namespace, { size = 4, maxAttempts = 2, busyRatio = 0.85, hintTtlMs = 2000, location, prefix = 'pool' } = {}) {
  if (!namespace?.idFromName) throw new TypeError('createPool needs a Durable Object namespace binding');
  let router = routers.get(namespace);
  if (!router || router.size !== size) {
    router = createOverflowRouter({ size, busyRatio, hintTtlMs });
    routers.set(namespace, router);
  }
  const options = location ? { locationHint: location } : undefined;
  const byName = (name) => namespace.get(namespace.idFromName(name), options);
  const stub = (index) => byName(`${prefix}-${index}`);

  return {
    size,
    /** Routes a request into the pool (overflow to the next object only while lower ones are busy). */
    fetch: (request) => routeWithOverflow(request, { router, stub, maxAttempts: Math.min(maxAttempts, size) }),
    /** A named object outside the pool. Its responses should still go through `strip()`. */
    object: byName,
    /** The stub of pool object `index` (RPC, warm-up). */
    stub,
    /** Removes the pool's internal headers (for responses from `object()`). */
    strip: stripPoolHeaders,
    /**
     * Wakes every pool object and opens its connection, e.g. before a known traffic spike.
     * @param {string} [url='https://pool.internal/health']  a URL your objects answer cheaply
     */
    async warm(url = 'https://pool.internal/health') {
      return Promise.all(
        Array.from({ length: size }, async (_, index) => {
          const started = Date.now();
          try {
            const response = await stub(index).fetch(new Request(url));
            await response.body?.cancel();
            return { index, status: response.status, ms: Date.now() - started };
          } catch (error) {
            return { index, status: 0, ms: Date.now() - started, error: String(error?.message ?? error) };
          }
        })
      );
    },
  };
}

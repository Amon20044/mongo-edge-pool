// Progressive overflow: which pool object a request goes to.
//
// Objects are tried in index order (object 0 first), so at low traffic one object does all the work
// and every other object stays asleep: no MongoDB connection, nothing billed. Each object reports its
// load on every response (`x-edge-pool-load: active/limit`). When an object is at `busyRatio` of its
// limit, or refused a request before running it (`x-edge-pool-busy: 1`), this Worker isolate skips it
// for `hintTtlMs` and new requests overflow to the next object. When load drops, traffic falls back to
// the lower objects and the idle ones close their connections (see ./idle.js).
//
// The hints are advisory and per isolate: no extra request, no shared state. The object always makes
// the final admission decision, so a stale hint costs at most one refused attempt.

import { startClock, elapsed, withServerTiming } from '../timing.js';

export const LOAD_HEADER = 'x-edge-pool-load';
export const BUSY_HEADER = 'x-edge-pool-busy';

/**
 * Parses a load header value.
 * @param {string | null | undefined} value  e.g. "3/64"
 * @returns {{ active: number, limit: number } | null}
 */
export function parseLoad(value) {
  const match = /^(\d+)\/(\d+)$/.exec(String(value ?? ''));
  if (!match) return null;
  const limit = Number(match[2]);
  return limit > 0 ? { active: Number(match[1]), limit } : null;
}

/**
 * Remembers, per Worker isolate, which objects said they are busy.
 *
 * @param {object} options
 * @param {number} options.size               objects in the pool
 * @param {number} [options.busyRatio=0.85]   load at which an object stops taking new requests here
 * @param {number} [options.hintTtlMs=2000]   how long a busy hint is trusted
 * @param {() => number} [options.now]
 */
export function createOverflowRouter({ size, busyRatio = 0.85, hintTtlMs = 2000, now = () => Date.now() }) {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  const busyUntil = new Map(); // object index → time its busy hint expires

  return {
    size,
    /** Object indexes in the order to try: free ones by index, then busy ones by soonest expiry. */
    order() {
      const t = now();
      const free = [];
      const busy = [];
      for (let i = 0; i < size; i += 1) {
        if ((busyUntil.get(i) ?? 0) > t) busy.push(i);
        else free.push(i);
      }
      busy.sort((a, b) => busyUntil.get(a) - busyUntil.get(b));
      return free.concat(busy);
    },
    /**
     * Learns from an object's response.
     * @returns {boolean} true when the object refused the request before running it (try another)
     */
    observe(index, response) {
      const refused = response.headers.get(BUSY_HEADER) === '1';
      const load = parseLoad(response.headers.get(LOAD_HEADER));
      if (refused || (load && load.active >= load.limit * busyRatio)) busyUntil.set(index, now() + hintTtlMs);
      else busyUntil.delete(index);
      return refused;
    },
  };
}

/**
 * The answer of an object at its limit. Nothing ran, so the router may send the same request,
 * even a write, to another object.
 *
 * @param {{ active: number, limit: number, requestId?: string | null, body?: unknown }} options
 *        `body` replaces the default JSON body (your API's error format)
 */
export function busyResponse({ active, limit, requestId = null, body }) {
  const payload = body ?? { error: { code: 'POOL_BUSY', message: 'Temporarily at capacity. Retry in a moment.' } };
  const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'retry-after': '1', [BUSY_HEADER]: '1', [LOAD_HEADER]: `${active}/${limit}` };
  if (requestId) headers['x-request-id'] = requestId;
  return new Response(JSON.stringify(payload), { status: 503, headers });
}

/** A copy of `response` carrying the object's load, for the router. */
export function withLoad(response, active, limit) {
  const headers = new Headers(response.headers);
  headers.set(LOAD_HEADER, `${active}/${limit}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Removes the pool's internal headers before a response leaves the Worker. */
export function stripPoolHeaders(response) {
  if (!response.headers.has(LOAD_HEADER) && !response.headers.has(BUSY_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(LOAD_HEADER);
  headers.delete(BUSY_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Sends a request through the pool: up to `maxAttempts` objects, moving on only when an object
 * refused it before running it. The body is read once, so a refused write is sent again unchanged.
 * Adds `Server-Timing: edge;dur=…;desc="pool-<i>"` (and `overflow;desc="<attempts>"`).
 *
 * @param {Request} request
 * @param {object} options
 * @param {ReturnType<typeof createOverflowRouter>} options.router
 * @param {(index: number) => { fetch(request: Request): Promise<Response> }} options.stub
 * @param {number} [options.maxAttempts=2]
 */
export async function routeWithOverflow(request, { router, stub, maxAttempts = 2 }) {
  const started = startClock();
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const body = hasBody ? await request.arrayBuffer() : null;
  const order = router.order().slice(0, Math.max(1, maxAttempts));
  let last = null;
  let lastIndex = order[0];
  let attempts = 0;
  for (const index of order) {
    attempts += 1;
    const attempt = hasBody ? new Request(request, { body }) : new Request(request);
    const response = await stub(index).fetch(attempt);
    lastIndex = index;
    last = response;
    if (!router.observe(index, response)) break;
    if (attempts < order.length) await response.body?.cancel();
  }
  return withServerTiming(stripPoolHeaders(last), [`edge;dur=${elapsed(started)};desc="pool-${lastIndex}"`, attempts > 1 ? `overflow;desc="${attempts}"` : null]);
}

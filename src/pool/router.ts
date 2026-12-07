// Progressive overflow: which pool object a request goes to.
//
// Objects are tried in index order (object 0 first), so at low traffic one object does all the work
// and every other object stays asleep: no MongoDB connection, nothing billed. Each object reports its
// load on every response (`x-edge-pool-load: active/limit`). When an object is at `busyRatio` of its
// limit, or refused a request before running it (`x-edge-pool-busy: 1`), this Worker isolate skips it
// for `hintTtlMs` and new requests overflow to the next object. When load drops, traffic falls back to
// the lower objects and the idle ones close their connections (see ./idle.ts).
//
// The hints are advisory soft state, kept per isolate: no extra request and no shared state. The
// object always makes the final admission decision, so a stale hint costs at most one refused attempt.

import { startClock, elapsed, withServerTiming } from '../timing.js';

/** Response header carrying an object's load as `active/limit`. Internal: removed before it leaves the Worker. */
export const LOAD_HEADER = 'x-edge-pool-load';
/** Response header set to `1` when an object refused a request before running it. Internal. */
export const BUSY_HEADER = 'x-edge-pool-busy';

/** An object's load as reported in {@link LOAD_HEADER}. */
export interface Load {
  active: number;
  limit: number;
}

/**
 * Parses a load header value such as `"3/64"`. Returns null for anything malformed. O(1).
 */
export function parseLoad(value: string | null | undefined): Load | null {
  const match = /^(\d+)\/(\d+)$/.exec(String(value ?? ''));
  if (!match) return null;
  const limit = Number(match[2]);
  return limit > 0 ? { active: Number(match[1]), limit } : null;
}

export interface OverflowRouterOptions {
  /** Objects in the pool. */
  size: number;
  /** Load at which an object stops taking new requests from this isolate. Default 0.85. */
  busyRatio?: number | undefined;
  /** How long a busy hint is trusted, in ms. Default 2000. */
  hintTtlMs?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

/** Per-isolate routing state: which objects recently said they were busy. */
export interface OverflowRouter {
  readonly size: number;
  /**
   * Object indexes in the order to try: free ones by index, then busy ones by soonest expiry.
   * O(size + b log b) for b busy objects; size is at most 64.
   */
  order(): number[];
  /**
   * Learns from an object's response. Returns true when the object refused the request before
   * running it, so the caller may try another object. O(1).
   */
  observe(index: number, response: Response): boolean;
}

/**
 * Remembers, per Worker isolate, which objects said they are busy. Memory O(size).
 */
export function createOverflowRouter({ size, busyRatio = 0.85, hintTtlMs = 2000, now = () => Date.now() }: OverflowRouterOptions): OverflowRouter {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  const busyUntil = new Map<number, number>(); // object index → time its busy hint expires

  return {
    size,
    order() {
      const t = now();
      const free: number[] = [];
      const busy: number[] = [];
      for (let i = 0; i < size; i += 1) {
        if ((busyUntil.get(i) ?? 0) > t) busy.push(i);
        else free.push(i);
      }
      busy.sort((a, b) => (busyUntil.get(a) ?? 0) - (busyUntil.get(b) ?? 0));
      return free.concat(busy);
    },
    observe(index, response) {
      const refused = response.headers.get(BUSY_HEADER) === '1';
      const load = parseLoad(response.headers.get(LOAD_HEADER));
      if (refused || (load && load.active >= load.limit * busyRatio)) busyUntil.set(index, now() + hintTtlMs);
      else busyUntil.delete(index);
      return refused;
    },
  };
}

export interface BusyResponseOptions {
  active: number;
  limit: number;
  requestId?: string | null | undefined;
  /** Replaces the default JSON body (your API's error format). */
  body?: unknown;
}

/**
 * The answer of an object at its limit: `503`, `Retry-After: 1`, and the busy header. Nothing ran,
 * so the router may send the same request, even a write, to another object.
 */
export function busyResponse({ active, limit, requestId = null, body }: BusyResponseOptions): Response {
  const payload = body ?? { error: { code: 'POOL_BUSY', message: 'Temporarily at capacity. Retry in a moment.' } };
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'retry-after': '1',
    [BUSY_HEADER]: '1',
    [LOAD_HEADER]: `${active}/${limit}`,
  };
  if (requestId) headers['x-request-id'] = requestId;
  return new Response(JSON.stringify(payload), { status: 503, headers });
}

/** A copy of `response` carrying the object's load, for the router. */
export function withLoad(response: Response, active: number, limit: number): Response {
  const headers = new Headers(response.headers);
  headers.set(LOAD_HEADER, `${active}/${limit}`);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Removes the pool's internal headers before a response leaves the Worker. */
export function stripPoolHeaders(response: Response): Response {
  if (!response.headers.has(LOAD_HEADER) && !response.headers.has(BUSY_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(LOAD_HEADER);
  headers.delete(BUSY_HEADER);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Anything with a `fetch(request)` method, such as a Durable Object stub. */
export interface FetchTarget {
  fetch(request: Request): Promise<Response>;
}

export interface RouteOptions {
  router: OverflowRouter;
  /** The object at a pool index. */
  stub: (index: number) => FetchTarget;
  /** Objects one request may try. Default 2. */
  maxAttempts?: number | undefined;
}

/**
 * Sends a request through the pool: up to `maxAttempts` objects, moving on only when an object
 * refused it before running it. The body is read once, so a refused write is sent again unchanged.
 * Adds `Server-Timing: edge;dur=…;desc="pool-<i>"` (and `overflow;desc="<attempts>"`).
 *
 * Time: O(size) to order plus at most `maxAttempts` object calls. Memory: one copy of the body.
 */
export async function routeWithOverflow(request: Request, { router, stub, maxAttempts = 2 }: RouteOptions): Promise<Response> {
  const started = startClock();
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  const order = router.order().slice(0, Math.max(1, maxAttempts));
  // A body is buffered only when a retry is possible; a single attempt streams it through.
  const body = hasBody && order.length > 1 ? await request.arrayBuffer() : null;
  let last: Response | null = null;
  let lastIndex = order[0] ?? 0;
  let attempts = 0;
  for (const index of order) {
    attempts += 1;
    const attempt = body ? new Request(request, { body }) : request;
    const response = await stub(index).fetch(attempt);
    lastIndex = index;
    last = response;
    if (!router.observe(index, response)) break;
    if (attempts < order.length) await response.body?.cancel();
  }
  return withServerTiming(stripPoolHeaders(last as Response), [`edge;dur=${elapsed(started)};desc="pool-${lastIndex}"`, attempts > 1 ? `overflow;desc="${attempts}"` : null]);
}

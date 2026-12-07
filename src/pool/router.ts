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
import { RetryBudget, type RetryBudgetOptions } from '../core/retry-budget.js';

/** Response header carrying an object's load as `active/limit`. Internal: removed before it leaves the Worker. */
export const LOAD_HEADER = 'x-edge-pool-load';
/** Response header set to `1` when an object refused a request before running it. Internal. */
export const BUSY_HEADER = 'x-edge-pool-busy';

/** An object's load as reported in {@link LOAD_HEADER}. */
export interface Load {
  active: number;
  limit: number;
  /** Smoothed time requests waited in the object's queue, in ms, when it reports one. */
  queueMs?: number | undefined;
}

/**
 * Parses a load header value such as `"3/64"` or `"3/64;q=12.5"`. Returns null for anything
 * malformed. O(1).
 */
export function parseLoad(value: string | null | undefined): Load | null {
  const match = /^(\d+)\/(\d+)(?:;q=(\d+(?:\.\d+)?))?$/.exec(String(value ?? ''));
  if (!match) return null;
  const limit = Number(match[2]);
  if (!(limit > 0)) return null;
  const load: Load = { active: Number(match[1]), limit };
  if (match[3] !== undefined) load.queueMs = Number(match[3]);
  return load;
}

/** Formats a load for {@link LOAD_HEADER}. O(1). */
export function formatLoad({ active, limit, queueMs }: Load): string {
  return queueMs !== undefined && queueMs > 0 ? `${active}/${limit};q=${Math.round(queueMs * 10) / 10}` : `${active}/${limit}`;
}

export interface OverflowRouterOptions {
  /** Objects in the pool. */
  size: number;
  /** Load at which an object stops taking new requests from this isolate. Default 0.85. */
  busyRatio?: number | undefined;
  /** How long a busy hint is trusted, in ms. Default 2000. */
  hintTtlMs?: number | undefined;
  /** A reported queue delay above this many ms also marks an object busy. Default 25. */
  queueTargetMs?: number | undefined;
  /** At this load, suggest waking the next object ahead of need. Default 0.6; 1 or more turns it off. */
  warmRatio?: number | undefined;
  /** How long after suggesting a warm-up the same object is not suggested again, in ms. Default 10000. */
  warmTtlMs?: number | undefined;
  /** Retry budget for overflow attempts; false turns it off. Default: 10% of requests plus 10 per second. */
  retryBudget?: RetryBudgetOptions | false | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

/** What the router learned from one response. */
export interface Observation {
  /** The object refused before running anything: another object may be tried. */
  refused: boolean;
  /** An object worth waking ahead of need, or null. */
  warm: number | null;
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
  /**
   * Learns from a load report (from a header or an RPC reply). Marks the object busy when it refused,
   * reached `busyRatio`, or reported a queue delay above `queueTargetMs`; suggests a warm-up of the
   * next object when it reached `warmRatio`. O(1).
   */
  observeLoad(index: number, load: Load | null, refused: boolean): Observation;
  /** Counts one original request in the retry budget. O(1). */
  onRequest(): void;
  /** Takes a retry from the budget; false means do not retry. O(1). */
  allowRetry(): boolean;
}

/**
 * Remembers, per Worker isolate, which objects said they are busy. Memory O(size).
 */
export function createOverflowRouter({ size, busyRatio = 0.85, hintTtlMs = 2000, queueTargetMs = 25, warmRatio = 0.6, warmTtlMs = 10_000, retryBudget = {}, now = () => Date.now() }: OverflowRouterOptions): OverflowRouter {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  const busyUntil = new Map<number, number>(); // object index → time its busy hint expires
  const warmedAt = new Map<number, number>(); // object index → when a warm-up was last suggested
  const budget = retryBudget === false ? null : new RetryBudget({ ...retryBudget, now });

  function observeLoad(index: number, load: Load | null, refused: boolean): Observation {
    const t = now();
    const ratio = load ? load.active / load.limit : 0;
    const queued = load?.queueMs !== undefined && load.queueMs > queueTargetMs;
    if (refused || ratio >= busyRatio || queued) busyUntil.set(index, t + hintTtlMs);
    else busyUntil.delete(index);
    let warm: number | null = null;
    const next = index + 1;
    if (next < size && (refused || ratio >= warmRatio || queued) && t - (warmedAt.get(next) ?? -Infinity) >= warmTtlMs) {
      warmedAt.set(next, t);
      warm = next;
    }
    return { refused, warm };
  }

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
      return observeLoad(index, parseLoad(response.headers.get(LOAD_HEADER)), response.headers.get(BUSY_HEADER) === '1').refused;
    },
    observeLoad,
    onRequest() {
      budget?.onRequest();
    },
    allowRetry() {
      return budget ? budget.tryRetry() : true;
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
  /** Called with an object index worth waking ahead of need (see `warmRatio`). */
  onWarm?: ((index: number) => void) | undefined;
}

/**
 * Sends a request through the pool: up to `maxAttempts` objects, moving on only when an object
 * refused it before running it. The body is read once, so a refused write is sent again unchanged.
 * Adds `Server-Timing: edge;dur=…;desc="pool-<i>"` (and `overflow;desc="<attempts>"`).
 *
 * Time: O(size) to order plus at most `maxAttempts` object calls. Memory: one copy of the body.
 */
export async function routeWithOverflow(request: Request, { router, stub, maxAttempts = 2, onWarm }: RouteOptions): Promise<Response> {
  const started = startClock();
  router.onRequest();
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
    const seen = router.observeLoad(index, parseLoad(response.headers.get(LOAD_HEADER)), response.headers.get(BUSY_HEADER) === '1');
    if (seen.warm !== null) onWarm?.(seen.warm);
    if (!seen.refused) break;
    // A retry is safe (nothing ran) but not free: when every object is full, the budget stops
    // retries from multiplying the load.
    if (attempts >= order.length || !router.allowRetry()) break;
    await response.body?.cancel();
  }
  return withServerTiming(stripPoolHeaders(last as Response), [`edge;dur=${elapsed(started)};desc="pool-${lastIndex}"`, attempts > 1 ? `overflow;desc="${attempts}"` : null]);
}

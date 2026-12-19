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
/**
 * Request header: the Worker found every object full, so the object should queue this request for
 * up to this many ms instead of refusing it. Internal.
 */
export const WAIT_HEADER = 'x-edge-pool-wait';

/** An object's load as reported in {@link LOAD_HEADER}. */
export interface Load {
  active: number;
  limit: number;
  /** Requests delivered to the object over the last second. */
  rps?: number | undefined;
  /** Time spent waiting in the object's queue, in ms, when it reports one. */
  queueMs?: number | undefined;
}

/**
 * Parses a load header value such as `"3/64"` or `"3/64;q=12.5"`. Returns null for anything
 * malformed. O(1).
 */
export function parseLoad(value: string | null | undefined): Load | null {
  const match = /^(\d+)\/(\d+)(?:;q=(\d+(?:\.\d+)?))?(?:;r=(\d+))?$/.exec(String(value ?? ''));
  if (!match) return null;
  const limit = Number(match[2]);
  if (!(limit > 0)) return null;
  const load: Load = { active: Number(match[1]), limit };
  if (match[3] !== undefined) load.queueMs = Number(match[3]);
  if (match[4] !== undefined) load.rps = Number(match[4]);
  return load;
}

/** Formats a load for {@link LOAD_HEADER}. O(1). */
export function formatLoad({ active, limit, queueMs, rps }: Load): string {
  const value = queueMs !== undefined && queueMs > 0 ? `${active}/${limit};q=${Math.round(queueMs * 10) / 10}` : `${active}/${limit}`;
  return rps === undefined ? value : `${value};r=${rps}`;
}

export interface OverflowRouterOptions {
  /** Optional target for delivered requests/s per object, independent of concurrency. */
  objectMaxRps?: number | undefined;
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
  /**
   * From this load up to `busyRatio`, a growing share of new requests already goes to the next object
   * (0 at `rampRatio`, 100% at `busyRatio`), so load moves before an object is full. Default 0.6;
   * 1 or more turns it off.
   */
  rampRatio?: number | undefined;
  /** Load reports older than this are not used to balance, in ms. Default 5000. */
  freshMs?: number | undefined;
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
  /** Handler path only. The first destination and at most one safe spill target. */
  pickPair?(): number[];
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
  /** Busy hints to share with other isolates: [index, busyUntil] pairs still in force. O(size). */
  snapshot(): Array<[number, number]>;
  /** Adopts busy hints learned by other isolates (the later expiry wins). O(entries). */
  merge(entries: ReadonlyArray<[number, number]>): void;
  /**
   * Adopts other objects' load as relayed by the coordinator: [index, ratio, ageMs]. A report
   * replaces this isolate's own only when it is newer. It steers the ramp and the round robin
   * weights; it never sets or clears a busy hint. O(entries).
   */
  observePeers(peers: ReadonlyArray<readonly [number, number, number]>): void;
}

/**
 * Remembers, per Worker isolate, which objects said they are busy. Memory O(size).
 */
export function createOverflowRouter({ size, objectMaxRps, busyRatio = 0.85, hintTtlMs = 2000, queueTargetMs = 25, warmRatio = 0.6, warmTtlMs = 10_000, retryBudget = {}, rampRatio = 0.6, freshMs = 5000, now = () => Date.now() }: OverflowRouterOptions): OverflowRouter {
  if (!Number.isInteger(size) || size < 1) throw new RangeError('size must be a positive integer');
  if (objectMaxRps !== undefined && !(Number.isFinite(objectMaxRps) && objectMaxRps > 0)) throw new RangeError('invalid objectMaxRps');
  const busyUntil = new Map<number, number>(); // object index → time its busy hint expires
  const warmedAt = new Map<number, number>(); // object index → when a warm-up was last suggested
  const budget = retryBudget === false ? null : new RetryBudget({ ...retryBudget, now });
  // Last load report per object, and balancing state: ramp credit and smooth-WRR current weight.
  const ratioOf = new Float64Array(size);
  const seenAt = new Float64Array(size).fill(-Infinity);
  const credit = new Float64Array(size);
  const current = new Float64Array(size);
  let rotation = 0;
  const rampSpan = Math.max(1e-9, busyRatio - rampRatio);

  // The handler router only considers a hot prefix. No timer or cross-object RPC.
  let width = 1;
  let lastPressure = -Infinity;
  let lastRequest = -Infinity;
  function pickPair(): number[] {
    const t = now();
    if (t - lastRequest > Math.max(freshMs, hintTtlMs)) width = 1;
    else if (width > 1 && t - lastPressure >= hintTtlMs) {
      width--;
      lastPressure = t;
    }
    lastRequest = t;
    const busy = (i: number): boolean => (busyUntil.get(i) ?? 0) > t;
    const load = (i: number): number => t - seenAt[i]! > freshMs ? 0 : ratioOf[i]!;
    // Keep the low-load ramp instead of waking every object on the first sample.
    if (width === 1 && size > 1 && !busy(0) && !busy(1)) {
      const r = load(0);
      if (r >= rampRatio && r < busyRatio) {
        credit[0] = credit[0]! + (r - rampRatio) / rampSpan;
        if (credit[0]! >= 1) {
          credit[0] = credit[0]! - 1;
          return [1, 0];
        }
      }
      return [0, 1];
    }
    // Two distinct samples. Probe forward past busy hints only when necessary.
    const available = (start: number, except: number): number => {
      for (let offset = 0; offset < width; offset++) {
        const i = (start + offset) % width;
        if (i !== except && !busy(i)) return i;
      }
      return -1;
    };
    const a = available(Math.floor(Math.random() * width), -1);
    const b = available(Math.floor(Math.random() * width), a);
    if (b >= 0) return load(a) <= load(b) ? [a, b] : [b, a];
    // The next cold slot is only used on refusal or when the prefix is full.
    for (let i = width; i < size; i++) {
      if (busy(i)) continue;
      if (a >= 0) return [a, i];
      width = i + 1;
      lastPressure = t;
      return [i];
    }
    return [a >= 0 ? a : (rotation = (rotation + 1) % size)];
  }

  function observeLoad(index: number, load: Load | null, refused: boolean): Observation {
    const t = now();
    const ratio = load ? Math.max(load.active / load.limit, objectMaxRps ? busyRatio * (load.rps ?? 0) / objectMaxRps : 0) : 0;
    if (index >= 0 && index < size) {
      ratioOf[index] = refused ? 1 : ratio;
      seenAt[index] = t;
    }
    const queued = load?.queueMs !== undefined && load.queueMs > queueTargetMs;
    if (objectMaxRps && index >= width - 1 && index < size) {
      if (refused || ratio >= busyRatio || queued) width = Math.min(size, index + 2);
      if (refused || ratio >= 0.2 || queued) lastPressure = t;
    }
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

  /**
   * Three regimes, all O(size):
   *   fill first   free objects by index: pool-0 takes everything while it is lightly loaded;
   *   ramp         the first free object is between rampRatio and busyRatio: a share of requests
   *                proportional to how far it is into that band goes to the next object (spread
   *                evenly with a credit counter, not at random), so load moves before it is full;
   *   saturation   every object reported load at or above rampRatio recently: smooth weighted round
   *                robin (as in nginx) over the free objects, weighted by free capacity.
   * Busy objects come last; when every object is busy they rotate, so retries spread out.
   */
  function order(): number[] {
    const t = now();
    const free: number[] = [];
    const busy: number[] = [];
    for (let i = 0; i < size; i += 1) {
      if ((busyUntil.get(i) ?? 0) > t) busy.push(i);
      else free.push(i);
    }
    busy.sort((a, b) => (busyUntil.get(a) ?? 0) - (busyUntil.get(b) ?? 0));
    if (free.length === 0) {
      rotation = (rotation + 1) % busy.length;
      return busy.slice(rotation).concat(busy.slice(0, rotation));
    }
    let saturated = free.length > 1;
    for (let i = 0; i < size && saturated; i += 1) if (t - (seenAt[i] as number) > freshMs || (ratioOf[i] as number) < rampRatio) saturated = false;
    if (saturated) {
      let total = 0;
      let best = -1;
      for (const i of free) {
        const w = Math.max(1, Math.round((1 - Math.min(1, ratioOf[i] as number)) * 100));
        total += w;
        current[i] = (current[i] as number) + w;
        if (best < 0 || (current[i] as number) > (current[best] as number)) best = i;
      }
      current[best] = (current[best] as number) - total;
      const rest = free.filter((i) => i !== best).sort((a, b) => (ratioOf[a] as number) - (ratioOf[b] as number));
      return [best, ...rest, ...busy];
    }
    const first = free[0] as number;
    const r = t - (seenAt[first] as number) <= freshMs ? (ratioOf[first] as number) : 0;
    if (free.length > 1 && r >= rampRatio && r < busyRatio) {
      credit[first] = (credit[first] as number) + (r - rampRatio) / rampSpan;
      if ((credit[first] as number) >= 1) {
        credit[first] = (credit[first] as number) - 1;
        const second = free[1] as number;
        return [second, first, ...free.slice(2), ...busy];
      }
    }
    return free.concat(busy);
  }

  return {
    size,
    order,
    ...(objectMaxRps ? { pickPair } : {}),
    observe(index, response) {
      return observeLoad(index, parseLoad(response.headers.get(LOAD_HEADER)), response.status === 503 && response.headers.get(BUSY_HEADER) === '1').refused;
    },
    observeLoad,
    onRequest() {
      budget?.onRequest();
    },
    allowRetry() {
      return budget ? budget.tryRetry() : true;
    },
    snapshot() {
      const t = now();
      const out: Array<[number, number]> = [];
      for (const [i, until] of busyUntil) if (until > t) out.push([i, until]);
      return out;
    },
    merge(entries) {
      for (const [i, until] of entries) {
        if (!Number.isInteger(i) || i < 0 || i >= size || !(until > 0)) continue;
        if (until > (busyUntil.get(i) ?? 0)) busyUntil.set(i, until);
      }
    },
    observePeers(peers) {
      const t = now();
      for (const [i, ratio, ageMs] of peers) {
        if (!Number.isInteger(i) || i < 0 || i >= size || !(ratio >= 0) || !(ageMs >= 0) || ageMs > freshMs) continue;
        const at = t - ageMs;
        if (at <= (seenAt[i] as number)) continue;
        ratioOf[i] = Math.min(1, ratio);
        seenAt[i] = at;
        // Relayed loads steer the ramp and the weights only. They are up to a few seconds old, so
        // marking an object busy from one would keep calls away after it has drained; only the
        // object's own reply (or refusal) sets a busy hint.
      }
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
export function withLoad(response: Response, active: number, limit: number, rps?: number, queueMs?: number): Response {
  const headers = new Headers(response.headers);
  // Only admission can declare that the handler never ran.
  headers.delete(BUSY_HEADER);
  headers.delete(WAIT_HEADER);
  headers.set(LOAD_HEADER, formatLoad({ active, limit, rps, queueMs }));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** Removes the pool's internal headers before a response leaves the Worker. */
export function stripPoolHeaders(response: Response): Response {
  if (!response.headers.has(LOAD_HEADER) && !response.headers.has(BUSY_HEADER) && !response.headers.has(WAIT_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(LOAD_HEADER);
  headers.delete(WAIT_HEADER);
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
  /** One or two attempts including any wait. Default 2. */
  maxAttempts?: number | undefined;
  /** Called with an object index worth waking ahead of need (see `warmRatio`). */
  onWarm?: ((index: number) => void) | undefined;
  /** Allow queueing on the final attempt, within maxAttempts. Default true. */
  waitWhenFull?: boolean | undefined;
  /** How long that request may wait in the object's queue, in ms. Default 10000. */
  waitMs?: number | undefined;
  /**
   * Bodies up to this size are buffered so a refused request can be sent again. A larger (or
   * unknown-length) body is streamed to one object, marked to wait, never buffered. Default 1 MiB.
   */
  maxBufferBytes?: number | undefined;
  /** The name of an object in Server-Timing (`edge;desc=`). Default `pool-<index>`. */
  label?: ((index: number) => string) | undefined;
}

/**
 * Sends a request through the pool: up to `maxAttempts` objects (at most 2), moving on only when an object
 * refused it before running it. The body is read once, so a refused write is sent again unchanged.
 * Adds `Server-Timing: edge;dur=…;desc="pool-<i>"` (and `overflow;desc="<attempts>"`).
 *
 * Time: O(size) to order plus at most `maxAttempts` object calls. Memory: one copy of the body.
 */
export async function routeWithOverflow(request: Request, { router, stub, maxAttempts = 2, onWarm, waitWhenFull = true, waitMs = 10_000, maxBufferBytes = 1024 * 1024, label = (i) => `pool-${i}` }: RouteOptions): Promise<Response> {
  const started = startClock();
  if (request.signal.aborted) throw request.signal.reason;
  router.onRequest();
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  const declared = request.headers.get('content-length');
  const length = Number(declared ?? NaN);
  // A body without content-length (built from a string or buffer, or sent chunked) is read up to
  // maxBufferBytes: if it fits, its length is known and it is replayable and queueable like any other.
  const unknownLength = hasBody && (declared === null || !Number.isSafeInteger(length) || length < 0);
  const measured = unknownLength ? await readUpTo(request.body!, maxBufferBytes) : null;
  const replayable = !hasBody || (measured ? measured.complete : length > 0 && length <= maxBufferBytes);
  // All known busy, a streamed body or a single shard: make one queueable attempt.
  const candidates = router.pickPair?.() ?? router.order().slice(0, router.snapshot().length >= router.size ? 1 : 2);
  const order = candidates.slice(0, replayable && maxAttempts > 1 ? 2 : 1);
  const body: ArrayBuffer | null = measured?.complete ? measured.bytes : hasBody && order.length > 1 ? await request.arrayBuffer() : null;
  for (const [i, index] of order.entries()) {
    if (request.signal.aborted) throw request.signal.reason;
    const wait = waitWhenFull && i === order.length - 1;
    const headers = new Headers(request.headers);
    headers.delete(WAIT_HEADER);
    headers.delete(BUSY_HEADER);
    headers.delete(LOAD_HEADER);
    if (wait) headers.set(WAIT_HEADER, String(waitMs));
    if (body) headers.set('content-length', String(body.byteLength));
    // A body larger than maxBufferBytes with no declared length: the bytes already read, then the rest, to one object.
    const init: RequestInit = body ? { headers, body } : measured && !measured.complete ? ({ headers, body: measured.stream, duplex: 'half' } as RequestInit) : { headers };
    const attempt = new Request(request, init);
    // A transport exception, reset, or ordinary 503 is never proof of non-execution.
    const response = await stub(index).fetch(attempt);
    const refused = response.status === 503 && response.headers.get(BUSY_HEADER) === '1';
    const seen = router.observeLoad(index, parseLoad(response.headers.get(LOAD_HEADER)), refused);
    if (seen.warm !== null) onWarm?.(seen.warm);
    if (refused && i + 1 < order.length && router.allowRetry()) {
      await response.body?.cancel();
      continue;
    }
    return withServerTiming(stripPoolHeaders(response), [`edge;dur=${elapsed(started)};desc="${label(index)}"`, i ? 'overflow;desc="2"' : null, wait ? 'wait' : null]);
  }
  throw new Error('empty pool order');
}

type Measured = { complete: true; bytes: ArrayBuffer } | { complete: false; stream: ReadableStream<Uint8Array> };

/**
 * Reads a body until it ends or passes `limit` bytes. A body that ends within the limit comes back
 * as one buffer (its length is now known); a longer one as a stream that replays the chunks already
 * read and then the rest, so nothing is lost. O(min(size, limit)) memory.
 */
async function readUpTo(body: ReadableStream<Uint8Array>, limit: number): Promise<Measured> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return { complete: true, bytes: bytes.buffer };
    }
    chunks.push(value);
    size += value.byteLength;
    if (size > limit) break;
  }
  const stream = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const next = chunks.shift();
      if (next) return controller.enqueue(next);
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { complete: false, stream };
}

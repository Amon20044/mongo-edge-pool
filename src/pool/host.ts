// The Durable Object side: one connection, idle shutdown and admission, per Durable Object instance.
//
//   request ─► ready()  (a close in progress finishes first)
//           ─► admit?   (at maxInFlight: refused with 503 + x-edge-pool-busy before anything runs,
//                         or, for a request marked x-edge-pool-wait, queued FIFO until a slot frees)
//           ─► handler(client)
//           ─► response + x-edge-pool-load + Server-Timing
//   no work for idleMs ─► close the connection ─► the object hibernates (not billed)
//
// Admission is a try-acquire counter: a semaphore that never waits. Every step is O(1) time and the
// host uses O(waiting requests) memory, so the cost per request does not grow with traffic.

import { createConnection, type ConnectionStats } from '../mongo.js';
import { createIdleShutdown } from './idle.js';
import { busyResponse, withLoad, stripPoolHeaders, WAIT_HEADER } from './router.js';
import { startClock, elapsed, withServerTiming, objectLocation } from '../timing.js';

/** Events the host reports through `onEvent`, for logs or metrics. */
export type PoolHostEvent = { type: 'closed' } | { type: 'close-failed'; error: unknown };

export interface CreatePoolHostOptions<T> {
  /** Opens the database client, for example `new MongoClient(uri, edgeClientOptions())` then `connect()`. */
  open: () => Promise<T>;
  /** Closes it, for example `client.close()` or `mongoose.disconnect()`. */
  close: (client: T) => Promise<void> | void;
  /** Quiet time before the connection closes so the object can hibernate. Default 60000. */
  idleMs?: number | undefined;
  /** Requests run at once before the next one is refused with 503. Default 64. */
  maxInFlight?: number | undefined;
  /**
   * A request marked `x-edge-pool-wait` (the Worker found every object full) waits in a FIFO queue
   * for a slot instead of being refused. At most `waitQueue` × maxInFlight wait; more are refused.
   * Default 8; 0 refuses every request over the limit.
   */
  waitQueue?: number | undefined;
  /** The longest a request waits for a slot, in ms (and never longer than the Worker asked). Default 10000. */
  maxWaitMs?: number | undefined;
  /** Maximum declared request body bytes waiting for a slot. Unknown lengths cannot queue. */
  maxQueueBytes?: number | undefined;
  /** Report delivered request rate for routing. */
  reportRps?: boolean | undefined;
  /** The JSON body of a refusal, in your API's error format. */
  busyBody?: ((info: { active: number; limit: number; request: Request }) => unknown) | undefined;
  /** Add Server-Timing entries (`object;dur`, `queue;dur`). Default true. */
  timing?: boolean | undefined;
  /** Called with `{ type: 'closed' }` after an idle close and `{ type: 'close-failed', error }` if it fails. */
  onEvent?: ((event: PoolHostEvent) => void) | undefined;
}

export interface PoolHostStats {
  waiting: number;
  queuedBytes: number;
  refused: number;
  /** Requests and counted work running now. */
  active: number;
  /** The in-flight limit (maxInFlight). */
  limit: number;
  /** An idle close is scheduled. */
  idleTimerArmed: boolean;
  /** An idle close is running. */
  closing: boolean;
  connection: ConnectionStats;
}

export interface ServeOptions {
  /**
   * Default true. Use queueHere for a bounded named lane. Setting false bypasses admission.
   */
  admit?: boolean | undefined;
  /** Dedicated lane with no spill target: allow the same bounded queue on its only attempt. */
  queueHere?: boolean | undefined;
}

export interface TryRunOptions {
  /**
   * Admit up to this many more than `maxInFlight` (a bounded wait queue), for a caller that found
   * every object full and chose to wait rather than fail. Default 0.
   */
  extra?: number | undefined;
  /** A lower ceiling than maxInFlight for this call (a low-priority lane's share). Default maxInFlight. */
  cap?: number | undefined;
}

export interface PoolHost<T> {
  /** The open client (opens it on demand). Call it inside serve() or run(). */
  client(): Promise<T>;
  /** Serves one request: waits for a close in progress, applies admission, runs the handler. */
  serve(request: Request, handler: (client: T) => Promise<Response>, options?: ServeOptions): Promise<Response>;
  /** Runs counted non-request work (an alarm, an RPC method) with the client. */
  run<R>(fn: (client: T) => Promise<R>): Promise<R>;
  /**
   * Admits and runs work, or returns null at once when `maxInFlight` is reached. The check and the
   * reservation happen in the same synchronous step, so concurrent callers can never both pass a
   * check for the last slot. O(1).
   */
  tryRun<R>(fn: (client: T) => Promise<R>, options?: TryRunOptions): Promise<R> | null;
  /**
   * Counts long-lived work that spans requests (an open cursor, an interactive transaction), so the
   * idle close waits for it. Returns a release function; extra calls are ignored. O(1).
   */
  hold(): () => void;
  /** Closes the connection now; it reopens on the next use. */
  close(): Promise<void>;
  /** In-flight work, the limit, and the connection's opens and closes. */
  stats(): PoolHostStats;
  /** Requests and counted work running now. O(1). */
  readonly active: number;
  /** The in-flight limit (maxInFlight). */
  readonly limit: number;
}

/**
 * Creates the host that owns one Durable Object's database client.
 *
 * Create one per Durable Object instance (a field of your class), never at module scope: Cloudflare
 * ties sockets to the Durable Object that opened them, and another object in the same isolate may
 * not use them ("Cannot perform I/O on behalf of a different Durable Object").
 *
 * ```ts
 * export class PoolObject extends DurableObject<Env> {
 *   host = createPoolHost({
 *     open: async () => { const c = new MongoClient(this.env.MONGODB_URI, edgeClientOptions()); await c.connect(); return c; },
 *     close: (c) => c.close(),
 *     ...readPoolConfig(this.env),
 *   });
 *   fetch(request: Request) {
 *     return this.host.serve(request, async (client) => Response.json(await client.db('shop').collection('items').findOne()));
 *   }
 * }
 * ```
 */
export function createPoolHost<T>({ open, close, idleMs = 60_000, maxInFlight = 64, waitQueue = 8, maxWaitMs = 10_000, maxQueueBytes = 8 * 1024 * 1024, reportRps = false, busyBody, timing = true, onEvent = () => {} }: CreatePoolHostOptions<T>): PoolHost<T> {
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1) throw new RangeError('maxInFlight must be a positive integer');
  if (!Number.isSafeInteger(waitQueue) || waitQueue < 0) throw new RangeError('invalid waitQueue');
  if (!Number.isSafeInteger(maxWaitMs) || maxWaitMs < 0 || maxWaitMs > 2_147_483_647) throw new RangeError('invalid maxWaitMs');
  const connection = createConnection({ open, close });
  const idle = createIdleShutdown({
    idleMs,
    close: async () => {
      if (!connection.isOpen) return;
      await connection.close();
      onEvent({ type: 'closed' });
    },
    onError: (error) => onEvent({ type: 'close-failed', error }),
  });

  if (!Number.isSafeInteger(maxQueueBytes) || maxQueueBytes < 0) throw new RangeError('invalid maxQueueBytes');
  // Insertion order gives FIFO. A cancelled waiter frees its count and byte reservation immediately.
  const waiters = new Set<() => void>();
  let queuedBytes = 0;
  let refused = 0;
  const end = (): void => {
    idle.end();
    while (waiters.size && idle.active < maxInFlight) waiters.values().next().value?.();
  };
  function waitForSlot(request: Request, ms: number): Promise<boolean> | false {
    const bytes = request.body ? Number(request.headers.get('content-length') ?? NaN) : 0;
    if ((request.body && !bytes) || !Number.isSafeInteger(bytes) || bytes < 0 || bytes + queuedBytes > maxQueueBytes ||
        waiters.size >= maxInFlight * waitQueue || request.signal.aborted || !(ms > 0)) return false;
    queuedBytes += bytes;
    return new Promise((resolve) => {
      const deadline = Date.now() + ms;
      const finish = (ok: boolean): void => {
        if (!waiters.delete(grant)) return;
        clearTimeout(timer);
        request.signal.removeEventListener('abort', cancel);
        queuedBytes -= bytes;
        if (ok) idle.begin();
        resolve(ok);
      };
      const grant = (): void => finish(Date.now() < deadline && !request.signal.aborted);
      const cancel = (): void => finish(false);
      const timer = setTimeout(cancel, ms);
      waiters.add(grant);
      request.signal.addEventListener('abort', cancel, { once: true });
    });
  }
  // Two weighted one-second buckets. No background timer keeps an idle object awake.
  let second = 0, previous = 0, current = 0;
  function delivered(): number {
    const now = Date.now();
    const t = Math.floor(now / 1000);
    if (second !== t) {
      previous = t === second + 1 ? current : 0;
      current = 0;
      second = t;
    }
    return ++current + Math.round(previous * (1 - now % 1000 / 1000));
  }

  return {
    client: () => connection.get(),

    async serve(request, handler, { admit = true, queueHere = false } = {}) {
      const started = startClock();
      const rps = reportRps ? delivered() : undefined;
      // Reserve before waiting for an idle close, so arrivals during close are bounded too.
      let reserved = false;
      if (admit && idle.active >= maxInFlight) {
        const asked = queueHere ? maxWaitMs : Number(request.headers.get(WAIT_HEADER));
        reserved = await waitForSlot(request, Math.min(asked, maxWaitMs) - elapsed(started));
        if (!reserved) {
          refused += 1;
          const info = { active: idle.active, limit: maxInFlight, request };
          return busyResponse({ active: info.active, limit: maxInFlight, requestId: request.headers.get('x-request-id'), body: busyBody?.(info) });
        }
      }
      if (!reserved) idle.begin();
      try {
        // queue;dur only when the request really waited: for a queue slot or for an idle close in progress.
        const closing = idle.stats().closing;
        await idle.ready();
        const waited = reserved || closing ? elapsed(started) : 0;
        const client = await connection.get();
        if (request.signal.aborted) throw request.signal.reason;
        const response = await handler(client);
        const location = timing ? objectLocation() : null;
        const timed = timing ? withServerTiming(response, [`object;dur=${elapsed(started)}${location ? `;desc="${location}"` : ''}`, waited > 0 ? `queue;dur=${waited}` : null]) : response;
        return admit ? withLoad(timed, idle.active + waiters.size, maxInFlight, rps, reserved ? waited : undefined) : stripPoolHeaders(timed);
      } finally {
        end();
      }
    },

    async run(fn) {
      await idle.ready();
      idle.begin();
      try {
        return await fn(await connection.get());
      } finally {
        end();
      }
    },

    tryRun<R>(fn: (client: T) => Promise<R>, { extra = 0, cap }: TryRunOptions = {}): Promise<R> | null {
      const ceiling = Math.min(maxInFlight, cap ?? maxInFlight) + Math.max(0, extra);
      if (idle.active >= ceiling) return null;
      idle.begin(); // reserved before any await
      return (async () => {
        try {
          await idle.ready();
          return await fn(await connection.get());
        } finally {
          end();
        }
      })();
    },

    close: () => connection.close(),

    stats() {
      const { active, armed, closing } = idle.stats();
      return { active, waiting: waiters.size, queuedBytes, refused, limit: maxInFlight, idleTimerArmed: armed, closing, connection: connection.stats() };
    },

    hold() {
      idle.begin();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        end();
      };
    },

    get active() {
      return idle.active;
    },

    limit: maxInFlight,
  };
}

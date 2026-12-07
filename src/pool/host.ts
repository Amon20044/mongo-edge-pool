// The Durable Object side: one connection, idle shutdown and admission, per Durable Object instance.
//
//   request ─► ready()  (a close in progress finishes first)
//           ─► admit?   (at maxInFlight: refused with 503 + x-edge-pool-busy before anything runs)
//           ─► handler(client)
//           ─► response + x-edge-pool-load + Server-Timing
//   no work for idleMs ─► close the connection ─► the object hibernates (not billed)
//
// Admission is a try-acquire counter: a semaphore that never waits. Every step is O(1) time and the
// host is O(1) memory, so the cost per request does not grow with traffic.

import { createConnection, type ConnectionStats } from '../mongo.js';
import { createIdleShutdown } from './idle.js';
import { busyResponse, withLoad } from './router.js';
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
  /** The JSON body of a refusal, in your API's error format. */
  busyBody?: ((info: { active: number; limit: number; request: Request }) => unknown) | undefined;
  /** Add Server-Timing entries (`object;dur`, `queue;dur`). Default true. */
  timing?: boolean | undefined;
  /** Called with `{ type: 'closed' }` after an idle close and `{ type: 'close-failed', error }` if it fails. */
  onEvent?: ((event: PoolHostEvent) => void) | undefined;
}

export interface PoolHostStats {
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
   * Default true. `false` skips the in-flight limit: an object outside the pool (an admin lane, a
   * single writer) then queues instead of refusing.
   */
  admit?: boolean | undefined;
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
export function createPoolHost<T>({ open, close, idleMs = 60_000, maxInFlight = 64, busyBody, timing = true, onEvent = () => {} }: CreatePoolHostOptions<T>): PoolHost<T> {
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1) throw new RangeError('maxInFlight must be a positive integer');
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

  return {
    client: () => connection.get(),

    async serve(request, handler, { admit = true } = {}) {
      const started = startClock();
      await idle.ready();
      const queued = elapsed(started);
      if (admit && idle.active >= maxInFlight) {
        const info = { active: idle.active, limit: maxInFlight, request };
        return busyResponse({ active: info.active, limit: maxInFlight, requestId: request.headers.get('x-request-id'), body: busyBody?.(info) });
      }
      idle.begin();
      try {
        const response = await handler(await connection.get());
        const location = timing ? objectLocation() : null;
        const timed = timing ? withServerTiming(response, [`object;dur=${elapsed(started)}${location ? `;desc="${location}"` : ''}`, queued > 0 ? `queue;dur=${queued}` : null]) : response;
        return admit ? withLoad(timed, idle.active, maxInFlight) : timed;
      } finally {
        idle.end();
      }
    },

    run: (fn) => idle.run(async () => fn(await connection.get())),

    tryRun<R>(fn: (client: T) => Promise<R>, { extra = 0, cap }: TryRunOptions = {}): Promise<R> | null {
      const ceiling = Math.min(maxInFlight, cap ?? maxInFlight) + Math.max(0, extra);
      if (idle.active >= ceiling) return null;
      idle.begin(); // reserved before any await
      return (async () => {
        try {
          await idle.ready();
          return await fn(await connection.get());
        } finally {
          idle.end();
        }
      })();
    },

    close: () => connection.close(),

    stats() {
      const { active, armed, closing } = idle.stats();
      return { active, limit: maxInFlight, idleTimerArmed: armed, closing, connection: connection.stats() };
    },

    hold() {
      idle.begin();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        idle.end();
      };
    },

    get active() {
      return idle.active;
    },

    limit: maxInFlight,
  };
}

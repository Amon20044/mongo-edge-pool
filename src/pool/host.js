// The Durable Object side: one connection, idle shutdown and admission, per isolate.
//
//   request ─► ready()  (a close in progress finishes first)
//           ─► admit?   (at maxInFlight: refused with 503 + x-edge-pool-busy before anything runs)
//           ─► handler(client)
//           ─► response + x-edge-pool-load + Server-Timing
//   no work for idleMs ─► close the connection ─► the object hibernates (not billed)

import { createConnection } from '../mongo.js';
import { createIdleShutdown } from './idle.js';
import { busyResponse, withLoad } from './router.js';
import { startClock, elapsed, withServerTiming, objectLocation } from '../timing.js';

/**
 * Create it once per isolate (module scope), not per object or request: objects that share an isolate
 * then share one connection, and an idle close never cuts another object's work.
 *
 *   let host;
 *   const hostFor = (env) => (host ??= createPoolHost({
 *     open: async () => { const c = new MongoClient(env.MONGODB_URI, edgeClientOptions()); await c.connect(); return c; },
 *     close: (c) => c.close(),
 *     ...readPoolConfig(env),
 *   }));
 *
 * @template T
 * @param {object} options
 * @param {() => Promise<T>} options.open                  opens the database client
 * @param {(client: T) => Promise<void> | void} options.close
 * @param {number} [options.idleMs=60000]                  quiet time before closing
 * @param {number} [options.maxInFlight=64]                requests run at once before refusing (503)
 * @param {(info: { active: number, limit: number, request: Request }) => unknown} [options.busyBody]
 *        the JSON body of a refusal (your API's error format)
 * @param {boolean} [options.timing=true]                  add Server-Timing entries
 * @param {(event: { type: string, [key: string]: unknown }) => void} [options.onEvent]
 *        'closed' after an idle close, 'close-failed' with { error }
 */
export function createPoolHost({ open, close, idleMs = 60_000, maxInFlight = 64, busyBody, timing = true, onEvent = () => {} }) {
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
    /** The open client (opens it on demand). Call it inside serve() or run(). */
    client: () => connection.get(),

    /**
     * Serves one request.
     * @param {Request} request
     * @param {(client: T) => Promise<Response>} handler
     * @param {{ admit?: boolean }} [options]  admit: false skips the in-flight limit (an object
     *        outside the pool, such as an admin lane or a single writer, queues instead of refusing)
     */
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

    /** Runs non-request work (an alarm, an RPC method) as counted work, with the client. */
    run: (fn) => idle.run(async () => fn(await connection.get())),

    /** Closes the connection now (it reopens on the next use). */
    close: () => connection.close(),

    /** In-flight work, the limit, and the connection's opens and closes. */
    stats: () => {
      const { active, armed, closing } = idle.stats();
      return { active, limit: maxInFlight, idleTimerArmed: armed, closing, connection: connection.stats() };
    },
  };
}

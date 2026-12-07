// One MongoDB connection per Durable Object isolate.
//
// Workers cannot keep a TCP connection between requests; a Durable Object can. Open the client once,
// share it with every request the object serves, and close it when the object goes idle (./pool/idle.ts)
// so it can hibernate. The library does not import a driver: you pass `open` and `close`, so the same
// code works with the official `mongodb` driver, Mongoose, or anything else with a connect/close pair.

export interface ConnectionStats {
  /** A client is open or opening. */
  open: boolean;
  /** Times the client was opened. */
  opens: number;
  /** Times an open client was closed. */
  closes: number;
}

export interface Connection<T> {
  /** The open client; opens it on first use. Concurrent callers share one open. */
  get(): Promise<T>;
  /** Closes the client if one is open or opening. Safe to call at any time. */
  close(): Promise<void>;
  readonly isOpen: boolean;
  stats(): ConnectionStats;
}

export interface ConnectionOptions<T> {
  open: () => Promise<T>;
  close: (client: T) => Promise<void> | void;
}

/**
 * A lazily opened, single-flight connection.
 *
 *   const connection = createConnection({
 *     open: async () => { const client = new MongoClient(uri, edgeClientOptions()); await client.connect(); return client; },
 *     close: (client) => client.close(),
 *   });
 *   const client = await connection.get();   // concurrent callers share one open
 *   await connection.close();                // the next get() opens a new client
 *
 * Single flight: one promise is shared by every caller while the client opens, so a burst of N
 * requests on a cold object costs one connect, not N. A failed open is not cached. O(1) time and
 * memory per call.
 */
export function createConnection<T>({ open, close }: ConnectionOptions<T>): Connection<T> {
  if (typeof open !== 'function' || typeof close !== 'function') throw new TypeError('open and close must be functions');
  let pending: Promise<T> | null = null; // while opening or open
  let opens = 0;
  let closes = 0;

  return {
    get(): Promise<T> {
      if (!pending) {
        pending = Promise.resolve()
          .then(open)
          .then((client) => {
            opens += 1;
            return client;
          })
          .catch((error: unknown) => {
            pending = null;
            throw error;
          });
      }
      return pending;
    },
    async close(): Promise<void> {
      const current = pending;
      if (!current) return;
      pending = null;
      let client: T;
      try {
        client = await current;
      } catch {
        return; // it never opened
      }
      await close(client);
      closes += 1;
    },
    get isOpen(): boolean {
      return pending !== null;
    },
    stats(): ConnectionStats {
      return { open: pending !== null, opens, closes };
    },
  };
}

/** The MongoClient options `edgeClientOptions()` sets. A type alias, so it is assignable to `Record<string, unknown>`. */
export type EdgeClientOptions = {
  appName: string;
  maxPoolSize: number;
  minPoolSize: number;
  maxIdleTimeMS: number;
  maxConnecting: number;
  waitQueueTimeoutMS: number;
  serverSelectionTimeoutMS: number;
  connectTimeoutMS: number;
  socketTimeoutMS: number;
  retryWrites: boolean;
  retryReads: boolean;
};

/**
 * MongoDB driver options for a client owned by a Durable Object: a small pool that keeps no idle
 * sockets, fast failure when the pool is exhausted, and at most two sockets opening at once.
 * Every value can be overridden: these are battle-tested defaults, not limits.
 *
 * @param overrides  any MongoClient option; `maxPoolSize` (default 8) is sockets per object, so
 *                   objects × maxPoolSize is your cluster budget
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- `{}` = "no extra options"
export function edgeClientOptions<O extends Record<string, unknown> = {}>(overrides: O = {} as O): EdgeClientOptions & O {
  const requested = overrides['maxPoolSize'];
  const maxPoolSize = typeof requested === 'number' ? requested : 8;
  return {
    appName: 'mongo-edge-pool',
    maxPoolSize,
    minPoolSize: 0, // no idle sockets held: they would keep the object awake and billed
    maxIdleTimeMS: 20_000,
    maxConnecting: Math.min(2, maxPoolSize), // avoid connection storms when an object wakes under load
    waitQueueTimeoutMS: 5_000, // a request that cannot get a socket fails fast instead of piling up
    serverSelectionTimeoutMS: 8_000,
    connectTimeoutMS: 10_000,
    socketTimeoutMS: 30_000,
    retryWrites: true,
    retryReads: true,
    ...overrides,
  };
}

// One MongoDB connection per Durable Object isolate.
//
// Workers cannot keep a TCP connection between requests; a Durable Object can. Open the client once,
// share it with every request the object serves, and close it when the object goes idle (./pool/idle.js)
// so it can hibernate. The library does not import a driver: you pass `open` and `close`, so the same
// code works with the official `mongodb` driver, Mongoose, or anything else with a connect/close pair.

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
 * @template T
 * @param {{ open: () => Promise<T>, close: (client: T) => Promise<void> | void }} options
 */
export function createConnection({ open, close }) {
  if (typeof open !== 'function' || typeof close !== 'function') throw new TypeError('open and close must be functions');
  let pending = null; // Promise<T> while opening or open
  let opens = 0;
  let closes = 0;

  return {
    /** The open client; opens it on first use. A failed open is not cached: the next call retries. */
    get() {
      if (!pending) {
        pending = Promise.resolve()
          .then(open)
          .then((client) => {
            opens += 1;
            return client;
          })
          .catch((error) => {
            pending = null;
            throw error;
          });
      }
      return pending;
    },
    /** Closes the client if one is open or opening. Safe to call at any time. */
    async close() {
      const current = pending;
      if (!current) return;
      pending = null;
      let client;
      try {
        client = await current;
      } catch {
        return; // it never opened
      }
      await close(client);
      closes += 1;
    },
    get isOpen() {
      return pending !== null;
    },
    stats() {
      return { open: pending !== null, opens, closes };
    },
  };
}

/**
 * MongoDB driver options for a client owned by a Durable Object: a small pool that keeps no idle
 * sockets, fast failure when the pool is exhausted, and at most two sockets opening at once.
 * Every value can be overridden.
 *
 * @param {object} [overrides]  any MongoClient option
 * @param {number} [overrides.maxPoolSize=8]   sockets per object; objects × maxPoolSize is your cluster budget
 * @param {string} [overrides.appName='mongo-edge-pool']  shows up in Atlas metrics and server logs
 */
export function edgeClientOptions(overrides = {}) {
  const maxPoolSize = overrides.maxPoolSize ?? 8;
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

// mongo-edge-pool: MongoDB on Cloudflare Workers through a scale-to-zero pool of Durable Objects.

// The pool (Worker side and Durable Object side)
export { createPool } from './pool/pool.js';
export { createPoolHost } from './pool/host.js';
export { readPoolConfig, describePoolConfig, LOCATION_HINTS } from './pool/config.js';

// MongoDB
export { createConnection, edgeClientOptions } from './mongo.js';

// Building blocks (used by the above; exported for custom setups)
export { createOverflowRouter, routeWithOverflow, busyResponse, withLoad, stripPoolHeaders, parseLoad, LOAD_HEADER, BUSY_HEADER } from './pool/router.js';
export { createIdleShutdown } from './pool/idle.js';
export { startClock, elapsed, withServerTiming, objectLocation, resetObjectLocation } from './timing.js';

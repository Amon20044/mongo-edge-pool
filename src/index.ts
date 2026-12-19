// mongo-edge-pool (MEP): Hyperdrive-style connection pooling for MongoDB on Cloudflare Workers,
// through a scale-to-zero pool of Durable Objects.
//
// Two coordination layers, in your own Cloudflare account:
//
//   Worker (stateless, many isolates)       Durable Object (one per pool slot)
//   createPool(...).fetch(request)    ───►  createPoolHost(...).serve(request, handler)
//   · picks pool-0, pool-1, …                · owns the MongoClient (the warm connection)
//   · retries a refused request once          · admits up to maxInFlight, refuses the rest
//   · per-isolate busy hints, no shared state · closes the client after idleMs, then hibernates
//
// Neither layer calls a central service on the request path.

// The pool (Worker side and Durable Object side)
export { createPool } from './pool/pool.js';
export type { CreatePoolOptions, Pool, WarmResult, NamespaceLike, StubOf } from './pool/pool.js';
export { createPoolHost } from './pool/host.js';
export type { CreatePoolHostOptions, PoolHost, PoolHostStats, PoolHostEvent, ServeOptions } from './pool/host.js';
export { readPoolConfig, describePoolConfig, LOCATION_HINTS } from './pool/config.js';
export { createIsolateOwner, forwardHop, MAX_FORWARD_HOPS } from './pool/owner.js';
export type { IsolateOwner } from './pool/owner.js';
export { planConnections, planElastic, planFromBudget, MONITOR_SOCKETS } from './pool/budget.js';
export type { ConnectionPlan, ConnectionPlanInput, ElasticPlan, ElasticPlanInput, BudgetPlan, BudgetPlanInput } from './pool/budget.js';
export type { PoolConfig, PoolConfigRow, ReadPoolConfigOptions } from './pool/config.js';

// MongoDB
export { createConnection, edgeClientOptions } from './mongo.js';
export type { Connection, ConnectionOptions, ConnectionStats, EdgeClientOptions } from './mongo.js';

// Building blocks (used by the above; exported for custom setups)
export { createOverflowRouter, routeWithOverflow, busyResponse, withLoad, stripPoolHeaders, parseLoad, formatLoad, LOAD_HEADER, BUSY_HEADER, WAIT_HEADER } from './pool/router.js';
export type { OverflowRouter, OverflowRouterOptions, Observation, RouteOptions, FetchTarget, Load, BusyResponseOptions } from './pool/router.js';
export { createIdleShutdown } from './pool/idle.js';
export type { IdleShutdown, IdleShutdownOptions, IdleShutdownStats } from './pool/idle.js';
export { startClock, elapsed, withServerTiming, objectLocation, resetObjectLocation } from './timing.js';
export type { TimingEntry, Fetcher } from './timing.js';

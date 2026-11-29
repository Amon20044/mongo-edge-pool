# mongo-edge-pool

MongoDB pooling and admission control for Cloudflare Workers and Durable Objects. Cloudflare
Hyperdrive does not support MongoDB; this library builds the same benefits from Durable Objects:
a bounded number of database connections, however far Workers scale, with the important traffic
always served first.

No dependencies. Every building block is a small, deterministic class with its own tests.

```
Worker request ──► executor Durable Object (1 of N)  ◄── ExecutorRouter: rendezvous hashing / power of two choices
                     ├─ one MongoClient (edgeClientOptions: small pool, no idle sockets)
                     └─ Gate
                         1. TokenBuckets       ops/s budget per lane, unused capacity borrowed
                         2. PriorityAdmission  in-flight limit, lanes, admin reserve, bounded queues
                         3. AdaptiveLimit      AIMD on latency and overload errors moves the limit
                     the limit itself is leased from ──► coordinator Durable Object (LeaseTable)
```

## Why

- **Connections stay bounded.** N executors × `maxPoolSize` connections, whatever the request rate.
  This matters on shared clusters (Atlas Flex: 500 connections, 500 ops/s).
- **The admin lane always gets through.** It is `strict` (served first) and has `reserve` slots
  that background work can never take.
- **Overload is refused early, not queued forever.** Queues are bounded in length and wait time;
  past either, callers get an `OverloadError` with `status: 429` and `retryAfterMs`. Memory stays
  O(waiters) with a hard cap.
- **The limit follows the database.** Latency well above the baseline, or overload errors (pool
  checkout timeouts, throttling, "too many connections"), cut the limit multiplicatively. Health
  grows it by one, after a cooldown, only when the limit was actually used.
- **A global ceiling without a hop per query.** The coordinator leases blocks of capacity to
  executors (`LeaseTable`): the sum granted never exceeds the budget, a dead executor's lease is
  reclaimed after its TTL, and a stale executor's renewal is refused by epoch.

## Building blocks

| Class | What it does | Cost |
|---|---|---|
| `PriorityAdmission` | in-flight limit shared by lanes: strict priority, reserves, deficit round robin over weights, priority aging (no starvation), bounded queues, abort signals | O(lanes) per call |
| `AdaptiveLimit` | AIMD controller: latency p90 against a decaying baseline, overload errors, cooldown, [min, max] | O(window) |
| `TokenBuckets` | ops/s budget split by weight; a lane can borrow what idle lanes did not use, never another lane's share | O(lanes), no timers |
| `ExecutorRouter` | rendezvous hashing for keyed work (only a failed executor's keys move), power of two choices for the rest, a circuit breaker per executor | O(executors) |
| `CircuitBreaker` | closed / open / half open with a single trial | O(1) |
| `LeaseTable` | global budget granted in leased blocks with epochs and expiry | O(executors) |
| `Gate` | buckets → admission → work, feeding the adaptive limit | — |
| `createLeaseCoordinator`, `LeaseClient` | the coordinator Durable Object (leases persisted in its storage) and the executor side | — |

## Usage

```js
const { Gate, edgeClientOptions, ExecutorRouter, createLeaseCoordinator, LeaseClient } = require('mongo-edge-pool');
const { MongoClient } = require('mongodb');

// The coordinator Durable Object: at most 40 operations in flight over every executor.
export const DbCoordinator = createLeaseCoordinator({ budget: 40, ttlMs: 30000, maxBlock: 8 });

// An executor Durable Object: one client, one gate.
export class DbExecutor {
  constructor(state, env) {
    this.client = new MongoClient(env.MONGODB_URL, edgeClientOptions({ maxPoolSize: 8, appName: 'api' }));
    this.gate = new Gate({
      lanes: [
        { name: 'admin', weight: 8, reserve: 2, strict: true, maxQueue: 200, maxWaitMs: 10000 },
        { name: 'user', weight: 6, maxQueue: 1000, maxWaitMs: 5000 },
        { name: 'background', weight: 1, maxQueue: 100, maxWaitMs: 60000 },
      ],
      limit: { initial: 4, min: 1, max: 8 },
      opsPerSec: 100, // this executor's share of the cluster's ops budget
    });
    this.lease = new LeaseClient({ coordinator: env.DB_COORDINATOR.get(env.DB_COORDINATOR.idFromName('global')), executor: state.id.toString(), want: 8, gate: this.gate });
  }

  async find(lane, collection, filter) {
    await this.lease.ensure();
    return this.gate.run(lane, () => this.client.db().collection(collection).find(filter).limit(50).toArray());
  }
}

// In the Worker: pick an executor, keyed (sticky) or by load.
const router = new ExecutorRouter({ executors: ['db-0', 'db-1', 'db-2'] });
const id = router.forKey(teamId);
```

Map `OverloadError` to `429` with a `Retry-After` header (`Math.ceil(error.retryAfterMs / 1000)`).

## Sizing

- `maxPoolSize` per executor equals the gate's maximum limit: queue in the gate (bounded,
  prioritized, measured), not in the driver's pool (FIFO, unbounded).
- Executors × `maxPoolSize` plus every other client must stay under the cluster's connection
  limit, with headroom for deploys (old and new objects overlap for a few minutes).
- Cloudflare Workers can open only a few outbound connections at once per request:
  `edgeClientOptions` sets `maxConnecting` to at most 2.
- An open MongoDB socket keeps a Durable Object in memory (and billed) while it is open:
  `minPoolSize: 0` and `maxIdleTimeMS` let idle objects be evicted.

## Tests

```sh
npm test
```

## License

MIT

---
title: "Admission control: priority lanes and backpressure"
navTitle: Admission control
---

# Admission control

The pool host limits how many requests one object runs at once with `maxInFlight`. That is enough for
most APIs. The optional `mongo-edge-pool/admission` entry point gives you finer control inside one
object:

- **Priority lanes** with capacity reserved for important traffic.
- **An adaptive limit** that lowers concurrency when the database slows down, and raises it again
  when the database recovers.
- **Operations budgets** per second, shared fairly between lanes.
- **A global budget** across every pool object, leased from one coordinator object.

```js
import { Gate, DEFAULT_LANES, OverloadError } from 'mongo-edge-pool/admission';
```

## Gate

A `Gate` combines lanes, the adaptive limit, and an optional operations budget. Create one per
isolate, next to the host, and run each database operation through it:

```js
import { Gate } from 'mongo-edge-pool/admission';

const gate = new Gate({ limit: { initial: 16, min: 4, max: 64 }, opsPerSec: 500 });

const items = await gate.run('user', () => client.db('shop').collection('items').find().toArray());
```

When a lane is over its budget, or its queue is full or too old, `run()` throws an `OverloadError`
with `status` `429` and `retryAfterMs`. Answer with `429` and a `Retry-After` header:

```js
try {
  return Response.json(await gate.run('user', query));
} catch (error) {
  if (error instanceof OverloadError) {
    return Response.json({ error: 'Too many requests.' }, {
      status: 429,
      headers: { 'retry-after': String(Math.ceil(error.retryAfterMs / 1000)) },
    });
  }
  throw error;
}
```

## Lanes

Lanes are listed in order of importance. Each lane has these settings:

| Setting | Description |
|---|---|
| `name` | The lane's name, passed to `run()`. |
| `weight` | The lane's share of capacity when lanes compete. |
| `reserve` | Capacity that only this lane, or a more important one, can use. |
| `strict` | Served before every lane that is not strict. |
| `maxQueue` | The longest queue. Past it, new requests are refused at once. |
| `maxWaitMs` | The longest time a request waits in the queue before it is refused. |

`DEFAULT_LANES`:

| Lane | Weight | Reserve | Strict | Queue | Wait |
|---|---|---|---|---|---|
| `admin` | 8 | 2 | yes | 200 | 10 s |
| `user` | 6 | 0 | no | 1,000 | 5 s |
| `batch` | 3 | 0 | no | 100 | 30 s |
| `background` | 1 | 0 | no | 100 | 60 s |

When capacity frees up, strict lanes go first. The other lanes share it by weight (deficit round
robin). A request that has waited longer than `ageAfterMs` is served first in its lane's turn, so a
low-priority lane always makes progress.

## Adaptive limit

`AdaptiveLimit` changes the in-flight limit with additive increase and multiplicative decrease. For
each window (`windowMs`, or `minSamples` operations), it compares the 90th percentile latency with a
baseline: the best recent latency, which drifts slowly upward so it can follow a database that got
slower for good.

- When the window's latency is above `tolerance` times the baseline, or an operation failed with an
  overload error such as a checkout timeout, it multiplies the limit by `backoff`.
- When the window was healthy and traffic actually used the limit, it adds `step`.
- After a decrease, it waits `cooldownMs` before it raises the limit again.

The limit always stays between `min` and `max`, and it never grows while traffic is too low to test
it.

A `Gate` creates one for you from its `limit` option, and moves the admission limit whenever the
adaptive limit changes.

## Operations budget

`TokenBuckets` gives each lane a share of a rate in operations per second, by weight. A lane can
borrow spare tokens from lanes that are not using theirs. Pass `opsPerSec` to a `Gate` to turn it on.

## Global budget across objects

Each pool object limits itself. To cap the total across every object, for example to a share of your
cluster's connection limit, lease capacity from one coordinator object.

```js
import { DurableObject } from 'cloudflare:workers';
import { createLeaseCoordinator, LeaseClient, Gate } from 'mongo-edge-pool/admission';

// A Durable Object class. Bind it in your Wrangler configuration. Pass `base: DurableObject`:
// Cloudflare only allows the RPC calls LeaseClient makes on classes that extend it.
export const DbCoordinator = createLeaseCoordinator({ base: DurableObject, budget: 40, ttlMs: 30000, maxBlock: 8 });

// Inside a pool object:
const gate = new Gate({ limit: { initial: 8, max: 8 } });
const lease = new LeaseClient({
  coordinator: env.DB_COORDINATOR.get(env.DB_COORDINATOR.idFromName('global')),
  executor: ctx.id.toString(),
  want: 8,
  gate,
});
await lease.ensure();
```

The coordinator never grants more than `budget` in total. It stores its leases, so a restart keeps
honoring them until they expire. A lease that is not renewed within `ttlMs` is reclaimed. A stale
object cannot renew a lease that was granted again to someone else, because each grant has an
epoch. Set the `DB_GLOBAL_BUDGET` variable to change the budget without a deploy.

A pool object talks to the coordinator about once per lease, not once per operation: `ensure()` is
free while the lease has more than `renewBeforeMs` left. When a lease is granted, the gate's limit
and its adaptive ceiling both drop to it, so no later adaptive step can take the object above its
share.

> [!NOTE]
> Reserves never take the last slot. If a lease is smaller than the admin lane's reserve, the other
> lanes still get one slot, so a small grant slows them down instead of stopping them.

## Executor router

`ExecutorRouter` spreads work over a set of named executors, such as named Durable Objects:

- `forKey(key)` sends the same key to the same healthy executor (rendezvous hashing).
- `pick()` chooses the less busy of two random healthy executors (power of two choices).
- A circuit breaker stops sending work to an executor after repeated failures, and tries it again
  after `openMs`.

## Related

- [Architecture](architecture.md)
- [Operations](operations.md)

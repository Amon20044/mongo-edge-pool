---
title: "MongoDB connections and Durable Objects cost: sizing"
navTitle: Sizing and cost
---

# Sizing and cost

This page shows you how to choose `POOL_SIZE` and the client's `maxPoolSize`, check them against your
MongoDB connection limit, and estimate what the pool costs.

## Count connections

Each awake object opens one `MongoClient`. That client opens:

- Up to `maxPoolSize` connections for operations (8 with `edgeClientOptions()`).
- Up to two monitoring connections to each member of the replica set. Drivers open these in addition
  to the operation pool.

For a three-member replica set, one object can use up to `8 + 2 × 3 = 14` connections. The most the
pool can use is:

```txt
(POOL_SIZE + named objects) × (maxPoolSize + 2 × members)
```

With `POOL_SIZE=4`, one admin object, and a three-member replica set, that is `5 × 14 = 70`
connections. Most of the time far fewer are open, because objects wake only under load and
`minPoolSize` is `0`.

## Check your cluster's limit

Add everything else that connects to the same cluster: other services, scripts, analytics tools, and
a second copy of the pool while a deploy is in progress. Keep the total below about 80% of your
tier's limit.

MongoDB Atlas sets the connection limit per node, by cluster tier. For example, Free and Flex
clusters allow 500 and M10 clusters 1,500. Check the current limits for your tier in
[Atlas service limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/).

Instead of sizing `maxPoolSize` by hand, you can set `POOL_MAX_CONNECTIONS` to that number minus
headroom. Each object then starts small, grows while calls wait and MongoDB stays fast, and
shrinks when idle, inside a lease from `pool-0` that keeps the whole pool under the number. See
[elastic connections](environment.md#optional-elastic-connections).

## Choose the settings

| Your traffic | `POOL_SIZE` | `POOL_MAX_INFLIGHT` | `maxPoolSize` |
|---|---|---|---|
| A side project or a low-traffic API | 2 | 64 | 5 |
| A production API with steady traffic | 4 | 64 | 8 |
| Spiky traffic, for example a launch or a live event | 8 | 96 | 8 |

To size from your own numbers:

1. Measure how many requests one object serves per second. Read the `object;dur` entry in
   `Server-Timing`, or divide `maxInFlight` by the average time a request spends in the object.
2. Divide your peak requests per second by that number, and round up. That is the number of objects
   your peak needs.
3. Set `POOL_SIZE` one or two above it, so a slow moment does not refuse requests.

A larger `POOL_SIZE` costs nothing while traffic is low, because objects at the end of the list stay
asleep.

### From a connection budget: `planFromBudget`

When the limit is your cluster's connections, let `planFromBudget` do the arithmetic:

```js
import { planFromBudget } from 'mongo-edge-pool';

// 154 sockets per replica-set member for this app, pools of 8, 3 objects outside the routing range.
const plan = planFromBudget({ budget: 154, maxPoolSize: 8, reservedObjects: 3 });
// { objects: 12, maxPoolSize: 8, connections: 150, fits: true, warnings: [] }
const shards = plan.objects || 2; // 0 means the input was invalid: keep your default, log plan.warnings
```

Each object that may wake owns one client: `maxPoolSize` operation sockets plus 2 monitoring
sockets on each member. `budget` is per member by default (dedicated Atlas tiers, self-hosted).
Atlas M0 and Flex limit the whole cluster, so pass `scope: 'cluster'` and every member's monitors
are counted. Pass `objects` to fix the number of objects; the budget then lowers `maxPoolSize`. The
plan counts no deploy overlap, so keep that headroom outside `budget`. It never throws: a typo in a
Worker var gives `objects: 0` and a warning instead of an error at startup.

## Estimate the cost

Durable Objects are billed for requests and for duration, which is the time an object spends in
memory, measured in GB-seconds at 128 MB per object. Check current prices and included amounts on
the [Durable Objects pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/).

An object that never sleeps is in memory for the whole month:

```txt
0.125 GB × 2,592,000 seconds (30 days) = 324,000 GB-s
```

At $12.50 per million GB-s, that is about $4 per object per month, before the amount included in
your plan.

The idle close is what keeps this low. An object that serves traffic for six hours a day is billed
for about a quarter of that. An object that never wakes costs nothing. Without the idle close, an
open `MongoClient` keeps every object that ever woke in memory around the clock, because its sockets
and heartbeat timers never go quiet.

Each request to a pool object is also a Durable Object request. A refused attempt that is retried on
the next object counts twice, so a high overflow rate adds request charges. If `overflow` appears on
many responses, raise `POOL_MAX_INFLIGHT` or `POOL_SIZE`.

### Pool coordination

`pool-0` keeps the pool table; there is no extra object. On
[Cloudflare's pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), each
request to a Durable Object is billed, and an object is billed for duration while it is in memory
and not able to hibernate. What coordination adds:

- **Requests:** at most one heartbeat per active pool object other than `pool-0` per `beatMs`
  (default 1 second): at most 86,400 per object per day while that object has traffic all day,
  none while it is idle. `pool-0` updates its own row without a request. Three other objects busy
  around the clock send at most 7.8 million a month, $1.02 at $0.15 per million after the included
  million.
- **Duration:** none extra in practice. The router fills `pool-0` first, so whenever another object
  is busy `pool-0` is almost always awake already, holding its own connection.
- **Storage:** one small record of leases in `pool-0`'s SQLite, written on grant and release, not on
  every heartbeat.

It adds nothing to your MongoDB cluster. Raise `beatMs` to send fewer heartbeats; the pool table is
then refreshed less often.

## Related

- [Architecture](architecture.md)
- [Operations](operations.md)

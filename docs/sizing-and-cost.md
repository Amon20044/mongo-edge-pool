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

MongoDB Atlas sets the connection limit by cluster tier. For example, M10 clusters allow 1,500
connections. Check the current limits for your tier in
[Atlas service limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/).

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

### The coordinator

The coordinator is one more Durable Object per pool and cluster. On
[Cloudflare's pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/), an
object that is idle and able to hibernate is not billed for duration. The coordinator holds no
connections, sets no alarms and keeps no timers, so it is billed only while it handles a heartbeat.
What it costs:

- **Requests:** at most one heartbeat per active pool object per `beatMs` (default 1 second): at
  most 86,400 per object per day while that object has traffic all day, none while it is idle.
  Four objects busy around the clock send at most 10.4 million a month, $1.41 at $0.15 per million
  after the included million.
- **Duration:** the time to handle each heartbeat. No MongoDB connection, so no idle time is billed.
- **Storage:** one small record per lease and one for the placement, written on grant and release,
  not on every heartbeat.

It adds nothing to your MongoDB cluster. Raise `beatMs` to send fewer heartbeats; the pool table is
then refreshed less often.

### Requests are the larger cost at high traffic

Every query is one Durable Object request (an RPC call is billed as one request), and so is every
page of a streamed cursor and every step of a transaction. At $0.15 per million after the included
million, 100 queries a second around the clock is 259 million requests, about $39 a month. Connecting
per request has no Durable Object requests, but every request pays the connection setup and opens
new connections on your cluster. The [calculator](https://mep.heyamon.com/#calculator) shows both
parts for your traffic.

## Related

- [Architecture](architecture.md)
- [Operations](operations.md)

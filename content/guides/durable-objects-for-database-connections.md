---
title: "Durable Objects as a Database Connection Pool: How It Works"
description: "A Durable Object stays in memory between requests, so it can keep database sockets open. Learn threading, location hints, hibernation, billing and MEP's rules."
slug: durable-objects-for-database-connections
audience: advanced
keywords:
  - durable objects connection pool
  - durable objects database connection
  - durable objects hibernation billing
  - durable objects location hint
  - durable objects single threaded
  - cloudflare durable objects mongodb
updated: 2026-12-07
readingMinutes: 9
faq:
  - question: "Can a Durable Object keep a database connection open?"
    answer: "Yes. A Durable Object stays in memory between requests, so a client it opens, such as a MongoClient, can serve many requests. A plain Worker cannot reuse sockets across requests."
  - question: "Does an open database connection stop a Durable Object from hibernating?"
    answer: "Yes. An object can hibernate only when no outbound connection is open and no timers are scheduled. An open MongoClient has both, so the object stays in memory and is billed until you close the client."
  - question: "Are Durable Objects multi-threaded?"
    answer: "No. Each Durable Object is single-threaded and cooperatively multitasked. Many requests can wait on I/O at once, but only one runs JavaScript at a time, so CPU-heavy handlers delay every request on that object."
  - question: "Where does a Durable Object run?"
    answer: "Near the first request that creates it, unless you pass a location hint on the first get() call. Objects do not currently move after creation, so choose the hint nearest your database before the objects are created."
---

# How Durable Objects work as a database connection pool

A Durable Object can hold database connections because it stays in memory between requests, unlike a Worker. One object serves many requests on the same open client, and a set of named objects forms a pool with a fixed size. The hard parts are threading, placement, and billing, which this guide covers along with the rules MEP follows.

## What is a Durable Object?

A [Durable Object](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/) is a small stateful server on Cloudflare's network. Each one has a globally unique name, so every Worker in the world that asks for `pool-0` reaches the same instance. Each object can also have its own storage, though a connection pool does not need it.

You define a class, bind it to your Worker, and get a stub by name:

```js
const stub = env.POOL.get(env.POOL.idFromName('pool-0'));
const response = await stub.fetch(request);
```

Calling `get()` on a name that does not exist yet creates the object. Later calls reach the same object.

## Why can a Durable Object hold a socket?

A Worker invocation is tied to one request. Cloudflare states that [Workers cannot reuse I/O objects across requests](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/), so a socket opened during one request cannot serve the next.

A Durable Object has its own lifetime. It stays in memory while requests keep arriving, and for a while after. Code at module scope or in the object's fields survives from one request to the next. A `MongoClient` created there keeps its connection pool open, and every later request reuses it. Cloudflare's MongoDB guide reports about 300 ms of connection overhead without reuse, and about 35 ms per query on a warm connection.

## How does single-threaded execution affect a pool?

Each Durable Object is [single-threaded and cooperatively multitasked](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/), like JavaScript in a browser. In practice:

- **I/O overlaps.** While one request waits for MongoDB, the object runs other requests. Many queries can be in flight on one object at once, sharing the client's pool.
- **CPU does not overlap.** Parsing a large JSON body or sorting a big array blocks every other request on that object.
- **No locks.** Code between two `await` points runs without interruption, so counters and flags need no mutex.

Cloudflare also documents a [soft limit of 1,000 requests per second](https://developers.cloudflare.com/durable-objects/platform/limits/) for an individual object. Both limits point the same way: one object is one bottleneck, so a pool needs several objects and a way to spread load.

MEP keeps handlers I/O bound and spreads load with [progressive overflow](/guides/what-is-load-balancing): `pool-0` first, the next object only while earlier ones are busy.

## Where does a Durable Object run?

By default, Cloudflare creates an object in a data center near the first `get()` request. [Objects do not currently move](https://developers.cloudflare.com/durable-objects/reference/data-location/) after they are created.

For a connection pool, this default is risky. If the first request comes from Singapore and your cluster is in Frankfurt, every query from that object crosses the world. The distance between the object and the database matters more than the distance to the user, because a request often runs several queries.

Use a **location hint**: an option on the first `get()` call that asks Cloudflare to create the object near a region.

```js
const stub = env.POOL.get(env.POOL.idFromName('pool-0'), { locationHint: 'weur' });
```

| Hint | Region |
|---|---|
| `wnam` | Western North America |
| `enam` | Eastern North America |
| `sam` | South America |
| `weur` | Western Europe |
| `eeur` | Eastern Europe |
| `apac` | Asia-Pacific |
| `oc` | Oceania |
| `afr` | Africa |
| `me` | Middle East |

Keep three details in mind:

1. Only the first `get()` for an object uses the hint.
2. Hints are best effort. Cloudflare picks a data center that minimizes latency from the hinted region.
3. Some regions, such as `sam`, `afr`, and `me`, do not currently host Durable Objects. Objects hinted there spawn in a nearby supported location.

In MEP, set `POOL_LOCATION` once. To move an existing pool, change the pool's `prefix` so new objects are created under new names. Read `object;desc` in the `Server-Timing` header to see where each object runs.

## When is a Durable Object billed?

Durable Objects are billed for requests and for [duration](https://developers.cloudflare.com/durable-objects/platform/pricing/). Duration is wall-clock time while the object is running, or idle in memory but unable to hibernate. It is charged for 128 MB of memory per object, whatever the object actually uses. Requests running at the same time on one object share its duration.

| | Workers Free | Workers Paid |
|---|---|---|
| Requests | 100,000 per day | 1 million per month, then $0.15 per million |
| Duration | 13,000 GB-s per day | 400,000 GB-s per month, then $12.50 per million GB-s |

An object that never sleeps uses `0.125 GB × 2,592,000 s = 324,000 GB-s` in 30 days, which is about $4 at the paid rate before included usage.

## What is hibernation, and what prevents it?

Hibernation is when Cloudflare removes an idle object from memory. An object that is idle and eligible to hibernate is not billed for duration, even before the runtime removes it.

According to the [Durable Object lifecycle](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/), an object can hibernate only when all of these are true:

- No `setTimeout` or `setInterval` callbacks are scheduled.
- No I/O or `waitUntil()` work is unfinished, and **no outbound connection remains open**.
- No standard WebSocket API is in use.
- No request or event is still being processed.

A `MongoClient` breaks two of these rules. It keeps sockets open, and it runs heartbeat timers to monitor the replica set. Left open, it keeps the object in memory, and billed, around the clock. Every object that ever woke would stay awake.

So a pool that scales to zero must close the client when the object is idle. The close has to be safe: it must not cut off a request in flight, and a request that arrives during the close must not run on a dying client.

## How does MEP handle all of this?

MEP splits the work in two:

- `createPool` runs in your Worker. It picks an object for each request, retries on the next object when one refuses, and strips internal headers.
- `createPoolHost` runs in the Durable Object. It owns the client, admits or refuses each request, counts work in flight, and closes the client when idle.

### MEP's invariants

These rules hold in every code path, and the test suite covers each one:

| Invariant | Why it matters |
|---|---|
| A refusal happens before any work | A refused request had no effect on the database, so retrying a write on the next object is safe. |
| One client per object | Create the host per Durable Object instance, never at module scope. Cloudflare ties sockets to the object that opened them, so objects that share an isolate must not share a client. |
| No work runs on a closing client | A request that arrives during a close waits for it to finish, then reconnects. |
| Nothing keeps a sleeping object awake | After an idle close, no sockets or timers remain, so the object can hibernate. |
| Configuration never throws | An invalid `POOL_*` value falls back to its default and is reported in `warnings`. |

The idle close fires after `idleMs` with no work (60 seconds by default), with up to 20% jitter so objects that woke together do not all close at once. `edgeClientOptions()` sets `minPoolSize` to `0`, so the driver never holds idle sockets that would keep the object awake.

### What MEP trades away

| Choice | Cost |
|---|---|
| Busy hints kept per Worker isolate, not shared | A new isolate may send one request to a busy object. It is refused and retried, never lost. |
| Admission inside the object | A refused attempt adds one round trip between the Worker and the object. |
| Ordered wake-up | `pool-0` carries more load than the rest. |
| Idle close | The first request after a close pays for a new connection. |

Read [Architecture](/docs/architecture) for the full request flow.

## Next steps

- Set up a pool with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Estimate cost and connections with [Sizing and cost](/docs/sizing-and-cost).
- Plan deploys and warm-ups with [Operations](/docs/operations).
- Compare this design with [Hyperdrive and other options](/guides/mep-vs-hyperdrive-and-alternatives).

---
title: "Fix MongoDB 'Too Many Connections' in Serverless Apps"
description: "Serverless apps open MongoDB connections per instance, so spikes hit your cluster's limit. Learn to count connections and cap them with a Durable Object pool."
slug: mongodb-too-many-connections-serverless
audience: intermediate
keywords:
  - mongodb too many connections serverless
  - mongodb connection limit
  - atlas connection limit
  - mongodb connections spike
  - cloudflare workers mongodb connections
  - serverless database connections
  - maxPoolSize serverless
updated: 2026-12-07
readingMinutes: 8
faq:
  - question: "Why does my serverless app open so many MongoDB connections?"
    answer: "Each running instance of your function creates its own client and its own connection pool, plus monitoring connections to every replica set member. When traffic spikes, the platform runs many instances at once and the counts add up."
  - question: "How do I see how many connections my MongoDB cluster has?"
    answer: "Run db.serverStatus().connections in mongosh and read current and available, or open the Connections chart in the Atlas metrics view for your cluster."
  - question: "How does MEP limit MongoDB connections from Cloudflare Workers?"
    answer: "MEP holds the clients in a fixed pool of Durable Objects. The most connections it can open is the number of objects times the driver pool size plus monitoring connections, however far your Workers scale."
---

# How to fix MongoDB "too many connections" in serverless apps

Serverless apps hit MongoDB's connection limit because every running instance opens its own connections, and a traffic spike runs many instances at once. You fix it by putting a fixed number of long-lived clients between your functions and the database. On Cloudflare Workers, MEP does this with a pool of Durable Objects that caps the total.

This guide shows why the count grows, how to measure it, and how to bound it.

## What does the error look like?

The symptoms vary by driver and host. Common signs are:

- Connection errors or timeouts during traffic spikes, while the database CPU looks fine.
- `MongoServerSelectionError` or pool checkout timeouts in your logs.
- Atlas alerts that the cluster is near its connection limit.
- Atlas dropping connections under sustained overload. MongoDB documents [connection rate limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/) that protect cluster availability.

## Why do serverless apps open so many connections?

A connection is a long-lived network link to one database server. A normal Node.js server creates one `MongoClient` at startup, and that client keeps a pool of connections that every request shares. The number of connections stays steady.

Serverless changes this in two ways:

1. **Many instances.** The platform runs as many copies of your function as the traffic needs. Each copy has its own client and its own pool.
2. **Short lives.** Instances start and stop often. A new instance opens new connections, and old connections can linger until the server notices they are gone.

On Cloudflare Workers, it is stricter still. [Workers cannot reuse I/O objects across requests](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/), so a plain Worker opens new connections on every request. Under load, the number of connections tracks the number of requests in flight.

## How many connections does one client open?

A `MongoClient` opens more than you might expect. The MongoDB driver keeps:

- **Operation connections.** Up to `maxPoolSize` per server. The [default is 100](https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/connection-pools/).
- **Monitoring connections.** Drivers open up to two monitoring connections to each replica set member, in addition to the operation pool.

For a three-member replica set:

```txt
one client = maxPoolSize + 2 × 3 members
```

With the default `maxPoolSize` of 100, one busy client can reach 106 connections. With MEP's `edgeClientOptions()`, which sets `maxPoolSize` to 8, it is 14.

## How do you count your current connections?

Check what the cluster sees before you change anything.

1. Connect with `mongosh` and run:

   ```js
   db.serverStatus().connections
   ```

   `current` is the number of incoming connections, and `available` is how many more the server accepts. The [`serverStatus` reference](https://www.mongodb.com/docs/manual/reference/command/serverStatus/) lists the other fields.

2. In Atlas, open your cluster's metrics and look at the **Connections** chart during a traffic peak.

3. Give each app its own `appName` in the client options, for example `edgeClientOptions({ appName: 'my-api' })`. The name shows up in server logs and in `db.currentOp()`, so you can tell which service owns which connections.

## What is your cluster's limit?

Atlas sets the limit by cluster tier, per node. For example, MongoDB documents a [1,500 connection limit per node for an M10 cluster](https://www.mongodb.com/docs/atlas/reference/atlas-limits/), and Atlas reserves some connections per node for itself. Check the current number for your tier on that page.

Leave headroom. A good target is to keep your planned maximum under about 80% of the limit, after you add:

- Every service and script that connects to the same cluster.
- Analytics and admin tools.
- A second copy of your app during a deploy, when old and new instances run at once.

## Common fixes, and where they fall short

| Fix | Helps? | Limit |
|---|---|---|
| Create the client outside the handler | Yes, on platforms that reuse instances, such as [AWS Lambda](https://www.mongodb.com/docs/atlas/manage-connections-aws-lambda/) | Does not work on Workers, which cannot reuse sockets across requests |
| Lower `maxPoolSize` | Yes, per client | The total still grows with the number of instances |
| Upgrade the cluster tier | Raises the ceiling | Costs more, and the count can still grow without limit |
| Put a pooler in between | Yes, it caps the total | Hyperdrive does this for PostgreSQL and MySQL, [not MongoDB](https://developers.cloudflare.com/hyperdrive/) |

The real fix is a fixed set of long-lived clients that every request goes through. On Workers, that is a pool of Durable Objects.

## How does MEP bound connections?

MEP (`mongo-edge-pool`) keeps MongoDB clients in [Durable Objects](https://developers.cloudflare.com/durable-objects/). A Durable Object is a small stateful server on Cloudflare that stays in memory between requests. Your Worker sends each request into the pool instead of connecting to MongoDB itself.

The number of objects is fixed by `POOL_SIZE`. Each object opens one client. So the most connections the pool can ever open is:

```txt
(POOL_SIZE + named objects) × (maxPoolSize + 2 × replica set members)
```

For example, with `POOL_SIZE=4`, one admin object, `maxPoolSize` 8, and a three-member replica set:

```txt
(4 + 1) × (8 + 2 × 3) = 70 connections
```

That number does not change when your Workers scale out. A thousand concurrent requests still reach the cluster through at most five clients.

Most of the time far fewer connections are open:

- Objects wake in order. `pool-1` wakes only while `pool-0` is busy, so light traffic uses one object.
- `minPoolSize` is `0`, so an object does not hold idle connections it does not need.
- An object closes its client after `idleMs` with no work (60 seconds by default), then hibernates.

### What happens when the pool is full?

Instead of opening more connections, MEP pushes back:

1. Each object runs at most `POOL_MAX_INFLIGHT` requests at once (64 by default).
2. A full object answers `503` before running your code.
3. The Worker retries the request on the next object, up to `POOL_OVERFLOW_ATTEMPTS` objects.
4. If every object it tried is full, the caller gets the `503` and can retry later.

The database never sees more than the bounded number of connections, even during a spike.

## Choose the numbers

| Your traffic | `POOL_SIZE` | `POOL_MAX_INFLIGHT` | `maxPoolSize` | Maximum connections (3 members, no named objects) |
|---|---|---|---|---|
| A side project | 2 | 64 | 5 | 2 × 11 = 22 |
| A production API | 4 | 64 | 8 | 4 × 14 = 56 |
| Spiky traffic | 8 | 96 | 8 | 8 × 14 = 112 |

Set `maxPoolSize` with `edgeClientOptions({ maxPoolSize: 5 })` in your `open` function. [Sizing and cost](/docs/sizing-and-cost) shows how to size from your own request rate, and what each awake object costs.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Connections still high after moving to MEP | Other services, scripts, or a deploy overlap | Count every client with `appName`. Count two copies of the pool during deploys. |
| Callers get `503` with `POOL_BUSY` | Every object tried was full | Raise `POOL_MAX_INFLIGHT` or `POOL_SIZE`, or `POOL_OVERFLOW_ATTEMPTS`. |
| Objects never go to sleep | A timer, a change stream, or `minPoolSize` above `0` keeps them awake | Remove it, or move it to a separate named object. See [Operations](/docs/operations). |

## Next steps

- Set up a pool with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Read [Sizing and cost](/docs/sizing-and-cost) to choose `POOL_SIZE` and `maxPoolSize`.
- Cut the number of queries that reach the pool with [LazyLayers caching](/guides/cache-mongodb-reads-with-lazylayers).

---
title: "MEP FAQ: MongoDB Connection Pooling on Cloudflare Workers"
description: "Answers about MEP (mongo-edge-pool): what it is, cost, limits, Mongoose and Atlas support, security, deploys, regions, Hyperdrive, LazyLayers and contributing."
updated: 2026-12-07
---

# MEP frequently asked questions

Short, direct answers about MEP (`mongo-edge-pool`), MongoDB on Cloudflare Workers, and the ideas behind it.

## What is MEP?

MEP (Mongo Edge Pool, npm package `mongo-edge-pool`) is an open-source library that lets Cloudflare Workers use MongoDB with warm, pooled connections held in Durable Objects. Requests go to `pool-0` first and overflow to the next object only while earlier ones are busy. A full object refuses with `503` before running anything, so the Worker retries safely. Idle objects close MongoDB and hibernate, so the pool scales to zero.

## What problem does MEP solve?

MEP removes the per-request MongoDB connection cost on Workers, and caps how many connections your cluster sees. A plain Worker cannot reuse sockets across requests, so each request pays a TCP, TLS, and authentication handshake, which Cloudflare measures at about 300 ms. Under load, those per-request connections can also exhaust your cluster's connection limit. MEP keeps a small, fixed set of warm clients instead.

## Is there a Hyperdrive for MongoDB?

Not from Cloudflare: [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) supports only PostgreSQL and MySQL. MEP does the same job for MongoDB on Cloudflare Workers. It keeps warm, pooled MongoDB connections in Durable Objects, caps the number of connections, and closes them when traffic stops. See [Hyperdrive for MongoDB](/guides/hyperdrive-for-mongodb).

## Is MEP an alternative to Prisma Accelerate for MongoDB?

On Cloudflare Workers, yes. Prisma's [docs](https://www.prisma.io/docs/accelerate) say Accelerate retires on December 1, 2026 for databases outside Prisma Postgres, and suggest connecting directly for MongoDB. MEP pools that direct connection in Durable Objects, with no hosted proxy in between.

## What is connection pooling?

Connection pooling means opening a few database connections once and reusing them for many requests. Reuse skips the slow setup step, and the pool's size limits how many connections the database must handle. Read [What is connection pooling?](/guides/what-is-connection-pooling) for a beginner's walkthrough.

## What is load balancing, and does MEP do it?

Yes. Load balancing means spreading requests across several servers so none is overloaded. MEP changes how it spreads with the load: at low load it fills `pool-0` and keeps the other objects asleep; at medium load it sends a growing share to the next object before `pool-0` is full; when every object is loaded it uses weighted round robin by free capacity; and when every object is full, calls wait their turn in the objects in round robin instead of failing. pool-0, the pool's first object, shares every object's load, so each Worker balances on the whole pool. Read [What is load balancing?](/guides/what-is-load-balancing) for round robin, least connections, and other rules.

## What is a Durable Object?

A Durable Object is a small stateful server on Cloudflare's network with a globally unique name. Unlike a Worker, it stays in memory between requests, so it can keep a database connection open. Each object is single-threaded. Read [Durable Objects for database connections](/guides/durable-objects-for-database-connections) for details.

## What does "scale to zero" mean here?

Scale to zero means that with no traffic, no pool object is awake and the pool costs nothing for duration. After `idleMs` with no work (60 seconds by default), an object closes its MongoDB client. With no sockets or timers left, Cloudflare can hibernate it, and an object that is idle and eligible to hibernate is not billed for duration.

## Is MEP free?

Yes, MEP is free and open source under the MIT license. You pay Cloudflare for the Workers and Durable Objects it uses, and your MongoDB host for the database. MEP itself has no paid tier.

## Does MEP work on the Workers Free plan?

Yes, MEP works on the Workers Free plan, because it uses SQLite-backed Durable Objects, which the Free plan supports. The Free plan includes 100,000 Durable Object requests and 13,000 GB-s of duration per day. One object awake all day uses about 10,800 GB-s, so light traffic fits. Check current numbers on the [Durable Objects pricing page](https://developers.cloudflare.com/durable-objects/platform/pricing/).

## How much does MEP cost to run?

On the Workers Paid plan, an object that never sleeps costs about $4 per month in duration, before included usage. Cloudflare bills Durable Objects for requests and for time awake at 128 MB per object, and the Paid plan includes 400,000 GB-s per month. Because MEP wakes objects only under load and closes them when idle, most pools cost a fraction of that. [Sizing and cost](/docs/sizing-and-cost) shows the math.

## How do I install MEP?

Run `npm install mongo-edge-pool mongodb`, then add a Durable Object binding, a `new_sqlite_classes` migration, and the `nodejs_compat` flag to `wrangler.jsonc`. Write a pool object that calls `host.serve()`, and a Worker that calls `createPool(env.POOL, readPoolConfig(env)).fetch(request)`. The [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers) has every step.

## Do I need the nodejs_compat flag?

Yes, with MEP's example compatibility date you need `nodejs_compat`, because the MongoDB driver uses Node.js modules such as `net` and `tls`. Cloudflare's docs note that compatibility dates of `2026-08-04` or later turn Node.js compatibility on by default.

## Does MEP work with Mongoose?

Yes, MEP works with Mongoose. Pass `open: () => mongoose.connect(uri, edgeClientOptions({ autoIndex: false }))` and `close: () => mongoose.disconnect()` to `createPoolHost`. Turn off `autoIndex` and build indexes in a deploy step. See [Frameworks](/docs/frameworks).

## Does MEP work with MongoDB Atlas?

Yes, MEP works with MongoDB Atlas, including the free tier. Store the connection string as a Wrangler secret, and allow connections from Cloudflare in your cluster's [IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/). Set `POOL_LOCATION` to the location hint nearest your Atlas region.

## Does MEP work with self-hosted MongoDB?

Yes, MEP works with any MongoDB deployment the official driver can reach from Cloudflare over the internet. MEP has no dependencies and takes any client with an open and close pair, so it does not care where the server runs. Keep the server close to the pool objects for low latency.

## Can I use Hono or Express with MEP?

Yes, any code that returns a `Response` works as the handler. With Hono, pass the client through the environment: `app.fetch(request, { ...this.env, mongo: client })`. Express runs through `httpServerHandler` from `cloudflare:node`. [Frameworks](/docs/frameworks) shows both.

## Does MEP include TypeScript types?

Yes. MEP is written in strict TypeScript and ships compiled JavaScript (ES modules) with generated type declarations for both entry points, `mongo-edge-pool` and `mongo-edge-pool/admission`. Plain JavaScript projects use the same package with no build step, and your editor still shows the types and documentation.

## Can I use MEP with PostgreSQL or MySQL?

You can, because `createPoolHost` accepts any client with open and close functions, but Hyperdrive is the better choice for those databases. [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) is Cloudflare's managed pool for PostgreSQL and MySQL, with query caching. MEP is built and tested for MongoDB.

## How is MEP different from Hyperdrive?

Hyperdrive is a managed Cloudflare service for PostgreSQL and MySQL, and MEP is a library for MongoDB, which Hyperdrive does not support. Both keep connections warm and bounded. Hyperdrive also caches queries; with MEP you add a cache such as LazyLayers. Read [MEP vs Hyperdrive and alternatives](/guides/mep-vs-hyperdrive-and-alternatives).

## What happened to the Atlas Data API?

MongoDB deprecated and retired the Atlas Data API and HTTPS Endpoints. Apps that used it from Workers now need a driver over TCP. MEP gives that driver warm, pooled connections. MongoDB lists other alternatives on its [deprecation page](https://www.mongodb.com/docs/data-api-deprecation/).

## How many MongoDB connections will MEP open?

By default, at most `(POOL_SIZE + named objects) × (maxPoolSize + 2 × replica set members)`. With 4 pool objects, 1 admin object, `maxPoolSize` 8, and a three-member replica set, that is 70. The number does not grow when Workers scale out, and most of the time far fewer are open. Set `POOL_MAX_CONNECTIONS` (for example `400` on a Free or Flex cluster, which allows 500 per node) and each object's connections grow and shrink with its load, while `pool-0` keeps the whole pool inside that number. See [Sizing and cost](/docs/sizing-and-cost) and [elastic connections](/docs/environment#optional-elastic-connections).

## What are MEP's limits?

`POOL_SIZE` ranges from 1 to 64 objects, and `POOL_MAX_INFLIGHT` from 1 to 4,096 requests per object. Each Durable Object is single-threaded, so CPU-heavy handlers slow every request on that object. Cloudflare also documents a soft limit of 1,000 requests per second per object.

## Why do callers get a 503 with POOL_BUSY?

Every object was full, and the request could not get a place in an object's wait queue before its deadline (with the `db` client, calls wait their turn when every object is full; the queue is bounded). Nothing reached the database. Raise `POOL_MAX_INFLIGHT` or `POOL_SIZE`, raise `waitQueue` or `timeoutMs` for bursts, or cache more reads. [Operations](/docs/operations) has a troubleshooting table.

## Is it safe to retry writes?

Yes, MEP's own retries are safe for writes, because a busy object refuses before your handler runs. A refused write had no effect, so the Worker sends it to the next object. For your own retries (after a timeout, say), add an idempotency key, `insertOne(doc, { idempotencyKey })`, and the write runs at most once however many times it is sent.

## Why is the first request after a quiet period slower?

The object had closed its client to hibernate, so the first request opens a new connection. This is the trade for scale to zero. Raise `POOL_IDLE_MS` to keep objects awake longer, or call `pool.warm()` before a known spike.

## Where do the pool objects run?

The objects run near the location hint you set in `POOL_LOCATION`, such as `weur` or `enam`. Durable Objects do not currently move after creation, and only the first `get()` respects the hint. Set the hint nearest your database before objects are created, or change the pool's `prefix` to create new ones. Read `object;desc` in `Server-Timing` to see where each object runs.

## Does MEP work for users in many regions?

Yes, users anywhere reach the pool through your Worker, but each pool's objects sit in one region near your database. Database latency depends on the distance from the objects to the database, not from the user. For read-heavy global traffic, add a cache in the Worker, such as [LazyLayers with Workers KV](/guides/cache-mongodb-reads-with-lazylayers).

## Is MEP secure?

MEP keeps the database behind your Worker: the connection string lives in a Wrangler secret, and the pool's internal `x-edge-pool-*` headers are removed before responses leave the Worker. A Durable Object has no public URL of its own; only Workers with its binding can reach it. MEP does not handle authentication or input validation for your API, so do those in your code. Report vulnerabilities privately through [GitHub](https://github.com/Amon20044/mongo-edge-pool/security/advisories/new).

## What happens when I deploy a new version?

Cloudflare restarts each Durable Object with the new code, but busy objects can keep serving the previous version for a few minutes. Keep request and response formats compatible across one deploy. Count two copies of the pool in your connection budget, and run index builds and migrations in a deploy step, not when an object wakes.

## Can I use change streams or transactions?

Transactions, yes: `db.transaction(async (tx) => …)` runs an interactive transaction (read, decide, write) pinned to one pool object, retries it on transient errors, and aborts it if your Worker stops. `db.batch(calls, { transaction: true })` runs a fixed list in one round trip. Both need a replica set, which every Atlas cluster is. Change streams, no: `watch` is refused, because a stream keeps a connection open and stops the pool from sleeping. Run them on a server or a container.

## How do I monitor MEP?

Read the `Server-Timing` header on each response, which shows the answering object (`edge`), retries (`overflow`), time in the object and its location (`object`), and close waits (`queue`). Use `onEvent` for idle-close failures, `host.stats()` for one object's state, and [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) for history.

## How does MEP relate to LazyLayers?

LazyLayers is a sister project by the same author: a multi-layer cache that pairs with MEP. Its `getOrSet(key, loader)` reads memory, then Workers KV or Redis, then your loader, with stampede protection and pattern invalidation. Put it in the Worker in front of the pool, and repeat reads never wake an object. See [layerscache.com](https://layerscache.com) and the [LazyLayers guide](/guides/cache-mongodb-reads-with-lazylayers).

## Who maintains MEP?

MEP is written and maintained by [Amon](https://heyamon.com). It was extracted from the API of Evolve Gamer League, an esports platform, where it carries the backend's MongoDB traffic. The source is on [GitHub](https://github.com/Amon20044/mongo-edge-pool).

## How can I contribute?

Open an issue first for features or API changes, then send a focused pull request with tests. The project keeps zero runtime dependencies and strict invariants, such as refusing before any work runs. Run `npm run check` before you open the pull request. Read [CONTRIBUTING.md](https://github.com/Amon20044/mongo-edge-pool/blob/main/CONTRIBUTING.md).

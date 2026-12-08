---
title: "How to Connect MongoDB to Cloudflare Workers (2026 Guide)"
description: "Connect MongoDB to Cloudflare Workers by holding the MongoClient in Durable Objects. Compare per-request connects, Hyperdrive and MEP, then set it up."
slug: mongodb-on-cloudflare-workers
audience: intermediate
keywords:
  - mongodb cloudflare workers
  - connect mongodb from cloudflare worker
  - mongodb workers durable objects
  - hyperdrive mongodb
  - atlas data api alternative
  - mongoose cloudflare workers
  - mongo-edge-pool
updated: 2026-12-07
readingMinutes: 9
faq:
  - question: "Can Cloudflare Workers connect to MongoDB?"
    answer: "Yes. Workers can open TCP connections, so the official mongodb driver and Mongoose work with the nodejs_compat flag. A plain Worker cannot reuse the connection between requests, so hold the client in a Durable Object to keep it warm."
  - question: "Does Hyperdrive support MongoDB?"
    answer: "No. Hyperdrive supports PostgreSQL and MySQL wire protocols only. Cloudflare's own MongoDB guide recommends a Durable Object to keep MongoDB connections between requests."
  - question: "Is the MongoDB Atlas Data API still available?"
    answer: "No. MongoDB deprecated and retired the Atlas Data API and HTTPS Endpoints. Use the official driver over TCP instead, from a Durable Object if you want warm connections."
  - question: "How do I keep MongoDB connections warm on Workers?"
    answer: "Open the MongoClient inside a Durable Object and reuse it for every request that object serves. mongo-edge-pool (MEP) does this across a pool of objects, adds overflow and backpressure, and closes idle connections so objects hibernate."
---

# How to connect MongoDB to Cloudflare Workers

To connect MongoDB to Cloudflare Workers, run the official `mongodb` driver with the `nodejs_compat` flag, and keep the `MongoClient` inside a Durable Object so the connection survives between requests. MEP (`mongo-edge-pool`) packages this as a pool of Durable Objects that keep warm connections, take overflow under load, and sleep when idle.

This guide compares the options you have in 2026, then walks you through a full setup.

## Why is MongoDB on Workers different?

A Worker is a small function that runs on Cloudflare's network for each request. It does not keep a process running between requests. Cloudflare states that [Workers cannot reuse I/O objects across requests](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/), so a database connection opened in one request cannot serve the next.

A MongoDB connection is expensive to open. The driver needs a TCP handshake, a TLS handshake, authentication, and server selection before your first query runs. Cloudflare's MongoDB guide measures about 300 ms of connection overhead per request, and about 35 ms per query when the connection is reused.

Two problems follow:

- **Latency.** Every request pays the full connection cost.
- **Connection floods.** Each concurrent request opens its own connections. When traffic spikes, your cluster can hit its connection limit. Read [Why serverless apps hit "too many connections" on MongoDB](/guides/mongodb-too-many-connections-serverless) for the details.

## What are your options?

| Option | Works with MongoDB? | Warm connections | Bounded connections | Notes |
|---|---|---|---|---|
| New `MongoClient` per request | Yes | No | No | Simple. Fine for low traffic. Pays about 300 ms per request. |
| Atlas Data API (HTTP) | No longer | Not applicable | Not applicable | MongoDB [retired the Data API and HTTPS Endpoints](https://www.mongodb.com/docs/data-api-deprecation/). |
| Hyperdrive | No | Yes, for SQL | Yes, for SQL | [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) supports PostgreSQL and MySQL only. |
| One Durable Object with a client | Yes | Yes | Yes | Cloudflare's documented pattern. One object is one thread, so it is also one bottleneck. |
| MEP: a pool of Durable Objects | Yes | Yes | Yes | Overflow to more objects under load, refusal before work when full, idle close so objects hibernate. |

### Option 1: a new client per request

This is the shortest code, and it is the first example in [Cloudflare's MongoDB guide](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/):

```js
import { MongoClient } from 'mongodb';

export default {
  async fetch(request, env) {
    const client = new MongoClient(env.MONGODB_URI);
    await client.connect();
    const items = await client.db('shop').collection('items').find().limit(20).toArray();
    return Response.json(items);
  },
};
```

Use it for prototypes and low-traffic tools. Do not use it for an API with real traffic: each request pays the connection cost, and the connection count grows with concurrency.

### Option 2: the Atlas Data API

The Data API let you call MongoDB over HTTPS with no driver. MongoDB deprecated it together with HTTPS Endpoints, and it is no longer available. MongoDB's [deprecation page](https://www.mongodb.com/docs/data-api-deprecation/) lists alternatives, including running a driver yourself.

### Option 3: Hyperdrive

[Hyperdrive](https://developers.cloudflare.com/hyperdrive/) is Cloudflare's connection pooler for databases. It keeps connections warm near your database and caches queries. It speaks the PostgreSQL and MySQL wire protocols only. Cloudflare's docs say directly that Hyperdrive does not support MongoDB. If you are choosing between databases, read [MEP vs Hyperdrive and other options](/guides/mep-vs-hyperdrive-and-alternatives).

### Option 4: a Durable Object that holds the client

A [Durable Object](https://developers.cloudflare.com/durable-objects/) is a small stateful server with a unique name. Unlike a Worker, it stays in memory between requests, so it can keep a `MongoClient` open. Cloudflare's MongoDB guide shows this pattern with one object.

One object works, but it has limits you meet in production:

- A Durable Object is single-threaded. Every request to the app waits for the same object.
- An open `MongoClient` keeps sockets and heartbeat timers alive, so the object never becomes eligible to hibernate. Cloudflare bills it for every second it stays in memory.
- When the object is overloaded, requests queue up with no signal to the caller.

### Option 5: MEP, a pool of Durable Objects

MEP (`mongo-edge-pool`) turns option 4 into a pool. It is a small open-source library with zero runtime dependencies and an MIT license.

- **Warm connections.** Each awake object holds one `MongoClient` and shares it with every request it serves.
- **Progressive overflow.** Requests go to `pool-0` first. `pool-1`, `pool-2`, and so on wake only while the earlier objects are busy. This is a simple form of [load balancing](/guides/what-is-load-balancing).
- **Backpressure.** A full object answers `503` before it runs any of your code, so the Worker retries the request on the next object. Retrying a write is safe because nothing ran.
- **Scale to zero.** After `idleMs` with no work (60 seconds by default), an object closes MongoDB. With no sockets or timers left, it can hibernate and stop costing money.
- **Bounded connections.** Your cluster sees at most the number of objects times the driver's pool size.

## Set up MongoDB on Workers with MEP

### Before you start

You need:

- A Cloudflare account. Durable Objects with SQLite storage are available on the [Workers Free and Paid plans](https://developers.cloudflare.com/durable-objects/platform/pricing/).
- A MongoDB cluster and its connection string, for example a free [MongoDB Atlas](https://www.mongodb.com/atlas) cluster.
- Node.js 20 or later.

### Steps

1. Create a Worker project, or open an existing one, and install the packages:

   ```sh
   npm install mongo-edge-pool mongodb
   ```

2. Configure Wrangler. Add a Durable Object binding named `POOL`, a migration that creates the class with SQLite storage, and the `nodejs_compat` flag, because the driver needs Node.js APIs such as `net` and `tls`.

   ```jsonc
   // wrangler.jsonc
   {
     "name": "my-api",
     "main": "src/index.js",
     "compatibility_date": "2025-11-01",
     "compatibility_flags": ["nodejs_compat"],
     "durable_objects": { "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }] },
     "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool"] }],
     "vars": { "POOL_SIZE": "4", "POOL_LOCATION": "weur" }
   }
   ```

   Set `POOL_LOCATION` to the [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) closest to your MongoDB cluster: `wnam`, `enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, or `me`. Every query travels from the object to the database, so this distance matters most.

3. Write the pool object and the Worker. The pool object is one line; the Worker creates one `db` and queries it with the driver's calls:

   ```js
   // src/index.js
   import { DurableObject } from 'cloudflare:workers';
   import { MongoClient, BSON } from 'mongodb';
   import { readPoolConfig } from 'mongo-edge-pool';
   import { defineMongoObject, mongoEdge } from 'mongo-edge-pool/db';

   // The pool object: one warm MongoClient per object, closed after a quiet minute.
   export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}

   export default {
     async fetch(request, env, ctx) {
       const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) }).db('shop');
       const items = await db.collection('items').find({}, { limit: 20 });
       return Response.json(items);
     },
   };
   ```

   The Worker side (`mongoEdge`) routes each query to `pool-0` first and to the next object only while it is busy. The object side (`defineMongoObject`) owns the client, admits or refuses each query before it runs, shares identical reads, and closes the client when the object is idle. `find` and `aggregate` resolve to arrays. See [Database client](/docs/database-client) for the full API, or [Frameworks](/docs/frameworks) to run your own router inside the object.

4. Store the connection string as a [secret](https://developers.cloudflare.com/workers/configuration/secrets/), so it never appears in your code or config:

   ```sh
   npx wrangler secret put MONGODB_URI
   ```

5. Deploy:

   ```sh
   npx wrangler deploy
   ```

6. If your cluster restricts network access, allow connections from Cloudflare in its [IP access list](https://www.mongodb.com/docs/atlas/security/ip-access-list/).

### Check that it works

Send a request and read the `Server-Timing` header:

```sh
curl -i https://my-api.<your-subdomain>.workers.dev/
```

```txt
Server-Timing: object;dur=41.2;desc="SIN", edge;dur=58.9;desc="pool-1", overflow;desc="2"
```

- `edge` names the object that answered.
- `object` shows the time inside the object and the Cloudflare location it runs in. If the location is far from your cluster, change `POOL_LOCATION`.
- `overflow` appears only when a busy object refused the request and the Worker retried it.

The first request after a quiet period is slower, because the object reconnects. Later requests reuse the warm client.

## Use Mongoose, Hono or Express

The handler you pass to `host.serve()` can be any code that returns a `Response`. With Mongoose, `open` returns the Mongoose connection and `close` disconnects:

```js
import mongoose from 'mongoose';

host ??= createPoolHost({
  open: () => mongoose.connect(env.MONGODB_URI, edgeClientOptions({ autoIndex: false })),
  close: () => mongoose.disconnect(),
  ...readPoolConfig(env),
});
```

Turn off `autoIndex` and build indexes in a deploy step instead. See [Frameworks](/docs/frameworks) for Hono, Express, and moving an existing API into the pool, and [Mongoose on Cloudflare Workers](/guides/mongoose-on-cloudflare-workers) for the errors Mongoose apps hit and how to fix them.

## Production checklist

- **Size the connection budget.** Total sockets are at most `(POOL_SIZE + named objects) × (maxPoolSize + 2 × replica set members)`. Keep that under about 80% of your tier's limit. See [Sizing and cost](/docs/sizing-and-cost).
- **Keep handlers I/O bound.** CPU-heavy work blocks the object's single thread for every request it serves.
- **Plan deploys.** Busy objects can serve the previous code for a few minutes after a deploy. Keep request formats compatible across one deploy. See [Operations](/docs/operations).
- **Cache repeated reads.** A cache in front of the pool means fewer requests wake objects. See [Cache MongoDB reads with LazyLayers](/guides/cache-mongodb-reads-with-lazylayers).

## Next steps

- Read [Architecture](/docs/architecture) for the request flow and the rules MEP never breaks.
- Clone the [example Worker](https://github.com/Amon20044/mongo-edge-pool/tree/main/examples/worker-mongodb) with reads, writes, an admin object, and a health route.
- Learn [why Durable Objects can hold database connections](/guides/durable-objects-for-database-connections).
- Make the rest of your Worker faster with [these tips](/guides/speed-up-cloudflare-workers).

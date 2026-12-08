---
title: "Get started: MongoDB on Cloudflare Workers in 4 steps"
navTitle: Get started
description: Add MEP to a Cloudflare Worker in four steps. Export one pool object class, create one db with the pool binding and your connection string, and query MongoDB through warm, pooled connections in Durable Objects that coordinate themselves.
---

# Get started

> [!TIP]
> **Already have an app** with Mongoose, Express or Hono and many routes? Follow
> [Move an existing app](existing-app.md) instead: the whole app runs in the pool and no query
> changes. This page is for new code and Workers that call MongoDB directly.

This guide adds MEP (mongo-edge-pool) to a Cloudflare Worker. At the end, your Worker has a `db`
that looks like the MongoDB driver's, and every query runs in a pool of Durable Objects that keep the
connection warm, wake only when traffic needs them, and sleep when traffic stops.

## Before you begin

You need:

- A Cloudflare account. Durable Objects with SQLite storage work on the Workers Free and Paid plans.
- A MongoDB connection string, for example from a [MongoDB Atlas](https://www.mongodb.com/atlas)
  cluster. Transactions and idempotency keys need a replica set; every Atlas cluster is one.
- Node.js 20 or later, and a Worker project. To create one, run `npm create cloudflare@latest`.

## 1. Install

```sh
npm i mongo-edge-pool mongodb
```

`mongodb` is the official driver. MEP does not bundle it: you pass it in, so you choose its version.

## 2. Export the pool object

Export one Durable Object class from your Worker's entry file. Everything it needs is passed in:
Cloudflare's `DurableObject` base class and the driver's `MongoClient` and `BSON`.

```ts
// src/index.ts
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON } from 'mongodb';
import { defineMongoObject } from 'mongo-edge-pool/db';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}
```

- **`MongoPool`** runs your queries. Each instance opens one `MongoClient`, shares it with every
  query it serves, and closes it after a quiet minute so the object can leave memory.
- **The pool coordinates itself.** Object 0 of the pool (`pool-0`) also keeps the pool table: the
  other objects send it a heartbeat at most once a second while they have traffic, never on the
  path of a query, and it tells each of them the others' load, so every Worker balances on the
  whole pool. With a global connection budget it also grants leases, stored in its own SQLite.
  `pool-0` is the object the router fills first, so this adds no extra object and no extra wake.
  See [Architecture](architecture.md#pool-coordination).
- `base: DurableObject` is required: Cloudflare only allows the RPC calls MEP makes on classes that
  extend it.
- `bson: BSON` makes every value an instance of the driver's own classes. Pass it to `mongoEdge()`
  too.
- It is a real class, so Wrangler binds it by name, `DurableObjectNamespace<MongoPool>` is fully
  typed, and you can add your own RPC methods.

## 3. Create one db and query it

In the same file, create the `db` from the binding and your connection string, then query it as you
would with the driver:

```ts
import { mongoEdge } from 'mongo-edge-pool/db';
import { readPoolConfig } from 'mongo-edge-pool';

interface Env {
  MONGO_POOL: DurableObjectNamespace<MongoPool>;
  MONGODB_URI: string;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) }).db('shop');

    const items = await db.collection('items').find({ inStock: true }).sort({ price: 1 }).limit(20);
    return Response.json(items);
  },
} satisfies ExportedHandler<Env>;
```

`mongoEdge()` is cheap to call on every request: its routing state lives once per Worker isolate.
Moving existing code is a one-line change:

```ts
// Before: a new connection on every request
const db = new MongoClient(env.MONGODB_URI).db('shop');

// After: warm, pooled connections in Durable Objects
const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON }).db('shop');
```

Every collection and database method of the driver works: cursors (`await` them, or stream them
with `for await`), interactive transactions, `db.command`, indexes. See
[Database client](database-client.md).

## 4. Configure Wrangler and deploy

Bind the class, add its migration, and enable `nodejs_compat` (the driver needs it):

```jsonc
{
  "name": "my-api",
  "main": "src/index.ts",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool"] }],
  "vars": {
    "POOL_SIZE": "4",
    "POOL_LOCATION": "weur"
  }
}
```

> [!IMPORTANT]
> Bind the class as `MONGO_POOL`: pool objects reach `pool-0` through that binding. Under another
> name, pass it as `defineMongoObject({ …, binding: 'MY_POOL' })`. `new_sqlite_classes` gives each
> object its SQLite storage, where `pool-0` keeps the leases.

> [!NOTE]
> **Upgrading from 2.0?** Nothing breaks: pool objects no longer call the separate
> `MongoCoordinator`, and its export still builds. To remove it, delete its export and binding and
> add a migration with your next tag: `{ "tag": "v3", "deleted_classes": ["MongoCoordinator"] }`.

`MONGODB_URI`, the binding, the flag and the migration are required. Every variable is listed,
with where to find its value, in [Environment variables](environment.md).

Set `POOL_LOCATION` to the [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)
closest to your MongoDB cluster, for example `weur` for Frankfurt or `apac` for Mumbai. Every query
travels from the object to the database, so this distance matters most. If you do not know the
region, set it to `auto`: the first request measures every region once and the deployment keeps the
fastest.

Store the connection string as a secret, then deploy:

```sh
npx wrangler secret put MONGODB_URI
npx wrangler types   # optional: generates the Env type from your Wrangler config
npx wrangler deploy
```

## Check that it works

Call your route twice. The first request after a deploy opens the connection and is slower; the
next ones reuse it. In the dashboard, the class appears under **Durable Objects**. A pool object's
`stats()` shows its connections, queue delay, shared reads and whether its heartbeat to `pool-0` is
healthy; on `pool-0`, `stats().pool` also shows every active object's load. See
[Observe the pool](database-client.md#observe-the-pool).

## Next steps

- [Database client](database-client.md): the full API, cursors, transactions, idempotency and errors.
- [Configuration](configuration.md): every setting and its battle-tested default. All of them can be changed.
- [Sizing and cost](sizing-and-cost.md): choose `POOL_SIZE` and estimate the cost.
- [Frameworks](frameworks.md): Mongoose, Hono and Express, and the lower-level `createPoolHost` API.
- [Algorithms](algorithms.md): how the pool decides, with time and memory costs.

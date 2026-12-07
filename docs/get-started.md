---
navTitle: Get started
description: Add MEP to a Cloudflare Worker in four steps. Export the pool object and its coordinator, create one db with the pool binding and your connection string, and query MongoDB through warm, pooled connections in Durable Objects.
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

## 2. Export the pool object and its coordinator

Export two Durable Object classes from your Worker's entry file. Everything they need is passed in:
Cloudflare's `DurableObject` base class and the driver's `MongoClient` and `BSON`.

```ts
// src/index.ts
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON } from 'mongodb';
import { defineMongoObject, defineMongoCoordinator } from 'mongo-edge-pool/db';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}
export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}
```

- **`MongoPool`** runs your queries. Each instance opens one `MongoClient`, shares it with every
  query it serves, and closes it after a quiet minute so the object can leave memory.
- **`MongoCoordinator`** is required. Pool objects send it a heartbeat at most once a second while
  they have traffic, never on the path of a query. It shares each object's load with the others,
  so every Worker balances on the whole pool, and it enforces a global connection budget if you set
  one. When the pool goes idle it gets no heartbeats and sleeps too. See
  [Architecture](architecture.md#the-coordinator).
- `base: DurableObject` is required: Cloudflare only allows the RPC calls MEP makes on classes that
  extend it.
- `bson: BSON` makes every value an instance of the driver's own classes. Pass it to `mongoEdge()`
  too.
- Both are real classes, so Wrangler binds them by name, `DurableObjectNamespace<MongoPool>` is
  fully typed, and you can add your own RPC methods.

## 3. Create one db and query it

In the same file, create the `db` from the binding and your connection string, then query it as you
would with the driver:

```ts
import { mongoEdge } from 'mongo-edge-pool/db';
import { readPoolConfig } from 'mongo-edge-pool';

interface Env {
  MONGO_POOL: DurableObjectNamespace<MongoPool>;
  MONGO_COORDINATOR: DurableObjectNamespace<MongoCoordinator>;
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

Bind both classes, add their migration, and enable `nodejs_compat` (the driver needs it):

```jsonc
{
  "name": "my-api",
  "main": "src/index.ts",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [
      { "name": "MONGO_POOL", "class_name": "MongoPool" },
      { "name": "MONGO_COORDINATOR", "class_name": "MongoCoordinator" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool", "MongoCoordinator"] }],
  "vars": {
    "POOL_SIZE": "4",
    "POOL_LOCATION": "weur"
  }
}
```

> [!IMPORTANT]
> Upgrading an existing Worker? Keep your `v1` migration as it is and add a new one for the
> coordinator: `{ "tag": "v2", "new_sqlite_classes": ["MongoCoordinator"] }`. Without the
> `MONGO_COORDINATOR` binding, every query fails with `MongoEdgeConfigError` naming the binding, so
> a missing binding shows up on the first request after a deploy, not later under load.

`MONGODB_URI`, both bindings, the flag and the migration are required. Every variable is listed,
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
next ones reuse it. In the dashboard, both classes appear under **Durable Objects**. A pool object's
`stats()` shows its connections, queue delay, shared reads and whether its coordinator heartbeat is
healthy; the coordinator's `stats()` shows every active object's load. See
[Observe the pool](database-client.md#observe-the-pool).

## Next steps

- [Database client](database-client.md): the full API, cursors, transactions, idempotency and errors.
- [Configuration](configuration.md): every setting and its battle-tested default. All of them can be changed.
- [Sizing and cost](sizing-and-cost.md): choose `POOL_SIZE` and estimate the cost.
- [Frameworks](frameworks.md): Mongoose, Hono and Express, and the lower-level `createPoolHost` API.
- [Algorithms](algorithms.md): how the pool decides, with time and memory costs.

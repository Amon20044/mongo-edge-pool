---
navTitle: Get started
description: Add MEP to a Cloudflare Worker in four steps. Create one db with the pool binding and your connection string, and query MongoDB through warm, pooled connections in Durable Objects.
---

# Get started

This guide adds MEP (mongo-edge-pool) to a Cloudflare Worker. At the end, your Worker has a `db`
that looks like the MongoDB driver's, and every query runs in a pool of Durable Objects that keep the
connection warm, wake only when traffic needs them, and sleep when traffic stops.

## Before you begin

You need:

- A Cloudflare account. Durable Objects with SQLite storage work on the Workers Free and Paid plans.
- A MongoDB connection string, for example from a [MongoDB Atlas](https://www.mongodb.com/atlas) cluster.
- Node.js 20 or later, and a Worker project. To create one, run `npm create cloudflare@latest`.

## 1. Install

```sh
npm i mongo-edge-pool mongodb
```

`mongodb` is the official driver. MEP does not bundle it: you pass it in, so you choose its version.

## 2. Add the pool object

Export the ready-made pool object from your Worker's entry file. Everything it needs is passed in:
Cloudflare's `DurableObject` base class and the driver's `MongoClient`.

```ts
// src/index.ts
import { DurableObject } from 'cloudflare:workers';
import { MongoClient } from 'mongodb';
import { defineMongoObject } from 'mongo-edge-pool/db';

export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient }) {}
```

- `base: DurableObject` is required: Cloudflare only allows the RPC calls MEP makes on classes that
  extend it.
- Optional: also pass `bson: BSON` (`import { MongoClient, BSON } from 'mongodb'`), here and to
  `mongoEdge()`, so every value uses the driver's own classes. See
  [Database client](database-client.md#how-a-query-travels).
- `MongoPool` is a real class, so Wrangler can bind it by name, `DurableObjectNamespace<MongoPool>`
  is fully typed, and you can add your own RPC methods to it.
- The object opens one `MongoClient` per cluster, shares it with every query, and closes it after a
  quiet minute so the object can hibernate.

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
    const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) }).db('shop');

    const items = await db.collection('items').find({ inStock: true }, { limit: 20, sort: { price: 1 } });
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
const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI }).db('shop');
```

Collection methods keep their names, arguments and results. The one difference: `find` and
`aggregate` resolve to arrays, because a cursor cannot cross the network. See
[Database client](database-client.md) for the full API.

## 4. Configure Wrangler and deploy

Bind the pool object, add its migration, and enable `nodejs_compat` (the driver needs it):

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

Only `MONGODB_URI`, the binding, the flag and the migration are required; every variable is listed,
with where to find its value, in [Environment variables](environment.md).

Set `POOL_LOCATION` to the [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)
closest to your MongoDB cluster, for example `weur` for Frankfurt or `apac` for Mumbai. Every query
travels from the object to the database, so this distance matters most.

Store the connection string as a secret, then deploy:

```sh
npx wrangler secret put MONGODB_URI
npx wrangler types   # optional: generates the Env type from your Wrangler config
npx wrangler deploy
```

## Check that it works

Call your route twice. The first request after a deploy opens the connection and is slower; the
next ones reuse it. In the dashboard, the pool object appears under **Durable Objects**; its
`/stats` route (see [Database client](database-client.md#observe-the-pool)) shows connections,
queue delay and how many reads were shared.

## Next steps

- [Database client](database-client.md): the full API, options, errors, batches and transactions.
- [Configuration](configuration.md): every setting and its battle-tested default. All of them can be changed.
- [Sizing and cost](sizing-and-cost.md): choose `POOL_SIZE` and estimate the cost.
- [Frameworks](frameworks.md): Mongoose, Hono and Express, and the lower-level `createPoolHost` API.
- [Algorithms](algorithms.md): how the pool decides, with time and memory costs.

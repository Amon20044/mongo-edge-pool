---
navTitle: Get started
description: Add MEP to a Cloudflare Worker and serve MongoDB queries from a pool of Durable Objects with warm connections, in about ten minutes.
---

# Get started

This guide adds MEP (mongo-edge-pool) to a Cloudflare Worker. At the end, your Worker sends each
request to a pool of Durable Objects that keep a MongoDB connection open, wake only when traffic needs
them, and sleep when traffic stops.

## Before you begin

You need:

- A Cloudflare account on the [Workers Paid plan](https://developers.cloudflare.com/workers/platform/pricing/). Durable Objects with SQLite storage are also available on the Free plan, with lower limits.
- A MongoDB connection string, for example from a [MongoDB Atlas](https://www.mongodb.com/atlas) cluster.
- Node.js 20 or later, and a Worker project. To create one, run `npm create cloudflare@latest`.

## 1. Install the package

Install MEP and the official MongoDB driver:

```sh
npm i mongo-edge-pool mongodb
```

MEP has no runtime dependencies of its own. It works with any version of the `mongodb` driver that
runs on Workers, and with Mongoose.

## 2. Add a pool object

Create `src/pool-object.js`. This Durable Object class holds the MongoDB client and serves requests:

```js
import { DurableObject } from 'cloudflare:workers';
import { MongoClient } from 'mongodb';
import { createPoolHost, readPoolConfig, edgeClientOptions } from 'mongo-edge-pool';

// One host per isolate: one client, admission, and idle shutdown.
let host;
const hostFor = (env) =>
  (host ??= createPoolHost({
    open: async () => {
      const client = new MongoClient(env.MONGODB_URI, edgeClientOptions());
      await client.connect();
      return client;
    },
    close: (client) => client.close(),
    ...readPoolConfig(env),
  }));

export class PoolObject extends DurableObject {
  fetch(request) {
    return hostFor(this.env).serve(request, async (client) => {
      const url = new URL(request.url);
      if (url.pathname === '/items') {
        const items = await client.db('shop').collection('items').find().limit(20).toArray();
        return Response.json(items);
      }
      return new Response('Not found', { status: 404 });
    });
  }
}
```

- `open` runs once, when the first request reaches a sleeping object. Requests that arrive while it
  connects wait for the same client.
- `close` runs after the object has been idle for `POOL_IDLE_MS` (60 seconds by default), so the
  object can hibernate and stop being billed.
- `edgeClientOptions()` returns driver options sized for a Durable Object: a pool of up to 8
  connections, none kept open when idle.

## 3. Route requests from your Worker

In your Worker entry file, send each request into the pool and re-export the object class:

```js
import { createPool, readPoolConfig } from 'mongo-edge-pool';
export { PoolObject } from './pool-object.js';

export default {
  fetch(request, env) {
    return createPool(env.POOL, readPoolConfig(env)).fetch(request);
  },
};
```

`createPool` sends the request to `pool-0`. When `pool-0` is full, it answers `503` before running
your code, and the Worker sends the same request to `pool-1`. Each response carries a
`Server-Timing` header that shows which object served it.

## 4. Configure Wrangler

Add the binding, the migration, and the `nodejs_compat` flag to your Wrangler configuration:

```jsonc
{
  "name": "my-api",
  "main": "src/index.js",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "POOL", "class_name": "PoolObject" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PoolObject"] }],
  "vars": {
    "POOL_SIZE": "4",
    "POOL_LOCATION": "weur"
  }
}
```

Set `POOL_LOCATION` to the [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint)
closest to your MongoDB cluster, for example `weur` for a cluster in Frankfurt or `apac` for one in
Mumbai. Every query travels from the object to the database, so this distance matters most.

## 5. Add the secret and deploy

Store the connection string as a secret, then deploy:

```sh
npx wrangler secret put MONGODB_URI
npx wrangler deploy
```

## 6. Check that it works

Send a request and read the `Server-Timing` header:

```sh
curl -si https://my-api.<your-subdomain>.workers.dev/items | grep -i server-timing
```

```txt
server-timing: object;dur=4;desc="FRA", edge;dur=6;desc="pool-0"
```

`edge` names the object that answered, and `object` shows the time spent inside it and the
Cloudflare location it runs in. The first request after a deploy opens the connection, so it is
slower. The next ones reuse it.

## Next steps

- Choose `POOL_SIZE` and estimate the cost in [Sizing and cost](sizing-and-cost.md).
- See every setting and its battle-tested default in [Configuration](configuration.md). All of them can be changed.
- Move an existing Mongoose, Hono or Express API into the pool with [Frameworks](frameworks.md).
- Warm the pool before a launch and monitor it with [Operations](operations.md).
- Give admin traffic its own lane with [Admission control](admission.md).

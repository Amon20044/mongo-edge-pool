---
title: "Mongoose, Hono and Express on Cloudflare Workers"
navTitle: Frameworks
---

# Frameworks

The simplest way to use MEP is the [database client](database-client.md): one class and one line,
and your code keeps the driver's calls. This page is for the lower-level API, when you want your own
Durable Object to run your own router (the MongoDB driver, Mongoose, Hono or Express) next to the
connection.

> [!TIP]
> Moving a whole existing app (many routes, Mongoose's default connection)? Follow
> [Move an existing app](existing-app.md): the recommended setup, step by step.

> [!IMPORTANT]
> **A connection belongs to one Durable Object.** Cloudflare ties sockets to the Durable Object
> that opened them; another object in the same isolate may not use them, and fails with "Cannot
> perform I/O on behalf of a different Durable Object". Either make the host a field of your class
> (one connection per object, as below), or keep one connection per isolate and let only the
> isolate's first object use it, the others forwarding to it
> ([Move an existing app](existing-app.md#a-your-app-uses-the-default-mongoose-connection-most-existing-apps)).

Every example below creates the host as a field:

```js
import { DurableObject } from 'cloudflare:workers';
import { MongoClient } from 'mongodb';
import { createPoolHost, readPoolConfig, edgeClientOptions } from 'mongo-edge-pool';

const hostFor = (env) =>
  createPoolHost({
    open: async () => {
      const client = new MongoClient(env.MONGODB_URI, edgeClientOptions());
      await client.connect();
      return client;
    },
    close: (client) => client.close(),
    ...readPoolConfig(env),
  });
```

## The MongoDB driver

```js
export class PoolObject extends DurableObject {
  host = hostFor(this.env);

  fetch(request) {
    return this.host.serve(request, async (client) => {
      const orders = client.db('shop').collection('orders');
      if (request.method === 'POST') {
        const result = await orders.insertOne(await request.json());
        return Response.json({ id: result.insertedId }, { status: 201 });
      }
      return Response.json(await orders.find().sort({ _id: -1 }).limit(20).toArray());
    });
  }
}
```

## Mongoose

Mongoose's default connection is global to the module, so it would be shared by every object in an
isolate. Give each object its own connection with `mongoose.createConnection()`, and register your
models on that connection.

```js
import mongoose from 'mongoose';
import { createPoolHost, readPoolConfig, edgeClientOptions } from 'mongo-edge-pool';

const orderSchema = new mongoose.Schema({ sku: String, qty: Number });

export class PoolObject extends DurableObject {
  host = createPoolHost({
    open: async () => {
      const conn = await mongoose.createConnection(this.env.MONGODB_URI, edgeClientOptions({ autoIndex: false })).asPromise();
      conn.model('Order', orderSchema);
      return conn;
    },
    close: (conn) => conn.close(),
    ...readPoolConfig(this.env),
  });

  fetch(request) {
    return this.host.serve(request, async (conn) => Response.json(await conn.model('Order').find().limit(20).lean()));
  }
}
```

Set `autoIndex: false`, and build indexes in a deploy step instead. Building indexes when an object
wakes slows its first request.

## Hono

Pass the client to Hono through the request's environment.

```js
import { Hono } from 'hono';

const app = new Hono();

app.get('/items', async (c) => {
  const items = await c.env.mongo.db('shop').collection('items').find().limit(20).toArray();
  return c.json(items);
});

export class PoolObject extends DurableObject {
  host = hostFor(this.env);

  fetch(request) {
    return this.host.serve(request, (client) => app.fetch(request, { ...this.env, mongo: client }));
  }
}
```

The Hono app itself can live at module scope: it holds routes, not connections. The Worker in front
stays the same: `createPool(env.POOL, readPoolConfig(env)).fetch(request)`.

## Express

Workers can run an Express app through `httpServerHandler` from `cloudflare:node`. Read
[Node.js HTTP servers on Workers](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/)
for the requirements. Hand the current object's host to the routes with `AsyncLocalStorage`, so two
objects in one isolate never see each other's client.

```js
import { AsyncLocalStorage } from 'node:async_hooks';
import { httpServerHandler } from 'cloudflare:node';
import express from 'express';

const current = new AsyncLocalStorage(); // the host of the object serving this request
const db = async () => (await current.getStore().client()).db('shop');

const app = express();
app.get('/items', async (req, res) => {
  res.json(await (await db()).collection('items').find().limit(20).toArray());
});
app.listen(8080);
const server = httpServerHandler({ port: 8080 });

export class PoolObject extends DurableObject {
  host = hostFor(this.env);

  fetch(request) {
    return this.host.serve(request, () => current.run(this.host, () => server.fetch(request, this.env, this.ctx)));
  }
}
```

The routes read the client through `db()`, which returns this object's open client. Do not keep the
client in a variable across requests: it changes after each idle close.

## An existing API

You can move a whole API into the pool. The Worker in front only routes, and the pool objects run
your existing router.

1. Move your request handling into a function that takes `(request, client)`.
2. Call it from the pool object's handler.
3. Replace the Worker's `fetch` with `pool.fetch(request)`.

Keep routes that must never wait behind user traffic, such as an admin panel, on a named object:

```js
export default {
  fetch(request, env) {
    const pool = createPool(env.POOL, readPoolConfig(env));
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/admin/')) return pool.object('admin').fetch(request).then(pool.strip);
    return pool.fetch(request);
  },
};
```

In the object, serve requests to the admin object with `{ admit: false }` so they queue instead of
being refused. See the [example Worker](../examples/worker-mongodb).

## Related

- [Operations](operations.md)
- [Admission control](admission.md)

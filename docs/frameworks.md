# Frameworks

The handler you pass to `host.serve()` receives the open client and returns a `Response`. Any
framework that can produce a `Response` works. This page shows the common setups.

In every example, `hostFor(env)` creates the host once per isolate, as in the
[quick start](../README.md#quick-start).

## The MongoDB driver

```js
export class PoolObject extends DurableObject {
  fetch(request) {
    return hostFor(this.env).serve(request, async (client) => {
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

Mongoose keeps one connection per process, so `open` returns the Mongoose instance and `close`
disconnects it.

```js
import mongoose from 'mongoose';
import { createPoolHost, readPoolConfig, edgeClientOptions } from 'mongo-edge-pool';

let host;
const hostFor = (env) =>
  (host ??= createPoolHost({
    open: () => mongoose.connect(env.MONGODB_URI, edgeClientOptions({ autoIndex: false })),
    close: () => mongoose.disconnect(),
    ...readPoolConfig(env),
  }));
```

Your models work as usual inside the handler. Set `autoIndex: false`, and build indexes in a deploy
step instead. Building indexes when an object wakes slows its first request.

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
  fetch(request) {
    return hostFor(this.env).serve(request, (client) => app.fetch(request, { ...this.env, mongo: client }));
  }
}
```

The Worker in front stays the same: `createPool(env.POOL, readPoolConfig(env)).fetch(request)`.

## Express

Workers can run an Express app through `httpServerHandler` from `cloudflare:node`. Read
[Node.js HTTP servers on Workers](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/)
for the requirements.

```js
import { httpServerHandler } from 'cloudflare:node';
import express from 'express';

let currentHost;
const db = async () => (await currentHost.client()).db('shop');

const app = express();
app.get('/items', async (req, res) => {
  res.json(await (await db()).collection('items').find().limit(20).toArray());
});
app.listen(8080);
const server = httpServerHandler({ port: 8080 });

export class PoolObject extends DurableObject {
  fetch(request) {
    currentHost = hostFor(this.env);
    return currentHost.serve(request, () => server.fetch(request, this.env, this.ctx));
  }
}
```

The routes read the client through `db()`, which returns the host's open client. Do not keep the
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

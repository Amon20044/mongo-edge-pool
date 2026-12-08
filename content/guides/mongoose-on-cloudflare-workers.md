---
title: "Mongoose on Cloudflare Workers: Setup, Errors and Fixes"
description: "Run Mongoose on Cloudflare Workers with nodejs_compat, keep its connection warm in Durable Objects, and fix the I/O, timeout and too-many-connections errors."
slug: mongoose-on-cloudflare-workers
audience: intermediate
keywords:
  - mongoose cloudflare workers
  - mongoose workers
  - mongoose durable objects
  - mongoose serverless connection
  - cannot perform i/o on behalf of a different request
  - cannot perform i/o on behalf of a different durable object
  - express mongoose cloudflare workers
  - hono mongoose
updated: 2026-12-08
readingMinutes: 8
faq:
  - question: "Does Mongoose work on Cloudflare Workers?"
    answer: "Yes. Turn on the nodejs_compat compatibility flag: Workers can open TCP connections, and Mongoose runs on the official MongoDB driver. What a plain Worker cannot do is keep the connection between requests, so run Mongoose inside a Durable Object to keep it warm."
  - question: "Why do I get \"Cannot perform I/O on behalf of a different request\" with Mongoose?"
    answer: "A Worker ties every socket to the request that opened it. A mongoose.connect() kept in a global variable is reused by the next request, which is not allowed. Either connect per request (slow), or move the app into a Durable Object, whose sockets are reused by every request it serves."
  - question: "Do I have to rewrite my Mongoose models to use MEP?"
    answer: "No. With MEP's existing-app setup the whole app, models included, runs inside the pool objects. Only mongoose.connect moves into the pool host's open function, with minPoolSize 0 so idle objects can sleep."
  - question: "Can I use Mongoose change streams (watch) on Workers?"
    answer: "Not in a pool that sleeps when idle: a change stream holds a connection open for as long as it runs. Run change streams in a long-running server or a Cloudflare Container near your database."
---

# Mongoose on Cloudflare Workers

Mongoose runs on Cloudflare Workers once the `nodejs_compat` flag is on, because Workers can open TCP connections and Mongoose uses the official MongoDB driver. A plain Worker cannot keep that connection between requests, so every request either reconnects (about 300 ms, by Cloudflare's own measurement) or fails with an I/O error. Run the app inside Durable Objects instead: MEP (`mongo-edge-pool`) runs your whole Mongoose app in a pool of them, keeps the connection warm, and leaves your models and queries unchanged.

## Does Mongoose work on Cloudflare Workers?

Yes, with two pieces of configuration:

- **`nodejs_compat`.** The MongoDB driver uses Node.js APIs (`net`, `tls`, `crypto`). Add `"compatibility_flags": ["nodejs_compat"]` to `wrangler.jsonc`. See [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/).
- **Network access to your cluster.** Workers do not connect from a fixed set of IP addresses, so in MongoDB Atlas allow access from anywhere (`0.0.0.0/0`) under **Network Access**, and rely on a strong database password stored as a Worker secret.

Mongoose itself needs no changes. The question is where its connection lives.

## Why is Mongoose slow, or failing, in a plain Worker?

Most Mongoose apps call `mongoose.connect()` once at startup and reuse that connection for every request. A Worker breaks both halves of that pattern:

- **No warm connection.** A Worker isolate can be started and stopped at any time, and Cloudflare runs many isolates at once. Each one would hold its own connection, and a fresh one pays for TCP, TLS and authentication: about 300 ms before the first query, according to [Cloudflare's MongoDB guide](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/).
- **No sharing between requests.** A Worker ties every socket to the request that opened it. A connection kept in a global variable and used by the next request fails with **"Cannot perform I/O on behalf of a different request"**.

So in a plain Worker you would connect and disconnect on every request. That works for low traffic, but it is slow, and under load it opens a connection per request in flight, which is how serverless apps hit [too many connections](/guides/mongodb-too-many-connections-serverless).

## Why do Durable Objects fix it?

A [Durable Object](/guides/durable-objects-for-database-connections) is a single instance that stays in memory between requests. A socket it opens stays usable by every request it serves, so one `mongoose.connect()` per object is reused, the way it is on a server. Cloudflare's MongoDB guide recommends this pattern, and reports about 35 ms per query once the connection is warm.

One object is one thread, though, and it closes only when you close it. MEP turns it into a pool:

- **Several objects**, woken in order: `pool-0` takes all the traffic while it is lightly loaded, and the next object only starts taking calls when the one before is busy.
- **A wait queue** when every object is full, instead of an error.
- **An idle close.** After a quiet minute each object disconnects Mongoose and leaves memory, so it stops being billed.

## The rule that trips up Mongoose: one owner per isolate

`mongoose.connect()` and `mongoose.model()` keep one connection for the whole JavaScript module. Cloudflare may run several of your Durable Objects in the same isolate, and it ties each socket to the object that opened it. A second object using Mongoose's global connection fails with **"Cannot perform I/O on behalf of a different Durable Object"**.

There are two fixes:

| Your app | Fix |
|---|---|
| Uses the default connection (`mongoose.connect`, `mongoose.model`), like most existing apps | The first object of an isolate owns the app and its connection; any other object in that isolate forwards its requests to it. Your models stay as they are. |
| Can register models on a connection you pass in | Give each object its own `mongoose.createConnection()` and register the models on it. No owner rule is needed. |

The [Move an existing app](/docs/existing-app) guide has the code for both.

## Set it up with MEP

The Worker in front only routes; the Durable Object runs your app.

```js
// src/worker.js: routes every request into the pool
import { createPool, readPoolConfig } from 'mongo-edge-pool';
export { ApiShard } from './shard.js';

export default {
  fetch(request, env) {
    return createPool(env.API_SHARD, { ...readPoolConfig(env), prefix: 'shard' }).fetch(request);
  },
};
```

```js
// src/shard.js: your Mongoose app, unchanged, inside the pool
import { DurableObject } from 'cloudflare:workers';
import mongoose from 'mongoose';
import { createPoolHost, readPoolConfig } from 'mongo-edge-pool';
import app from './app.js'; // your Hono app (or Express through httpServerHandler) and models

let host = null; // one per isolate, like Mongoose's connection
const hostFor = (env) =>
  (host ??= createPoolHost({
    open: () => mongoose.connect(env.MONGODB_URI, { maxPoolSize: 8, minPoolSize: 0, autoIndex: false }),
    close: () => mongoose.disconnect(),
    ...readPoolConfig(env),
  }));

let owner = null; // the first object of this isolate owns the app
export class ApiShard extends DurableObject {
  async fetch(request) {
    owner ??= this.ctx.id.toString();
    if (owner !== this.ctx.id.toString()) {
      return this.env.API_SHARD.get(this.env.API_SHARD.idFromString(owner)).serveFor(request);
    }
    return this.serveFor(request);
  }

  serveFor(request) {
    return hostFor(this.env).serve(request, () => app.fetch(request, this.env, this.ctx));
  }
}
```

Bind `ApiShard` in `wrangler.jsonc` with a `new_sqlite_classes` migration, store the connection string with `npx wrangler secret put MONGODB_URI`, and deploy. The full version, with an admin object that is never refused, background work after the response, and every setting explained, is in [Move an existing app](/docs/existing-app).

## Mongoose settings that matter on Workers

| Setting | Use | Why |
|---|---|---|
| `minPoolSize` | `0` | A socket kept open keeps the object awake and billed. |
| `maxPoolSize` | about `8` per object | Your cluster sees at most objects × (maxPoolSize + monitoring sockets). See [Sizing and cost](/docs/sizing-and-cost). |
| `autoIndex` | `false` | An object wakes often; building indexes on every wake slows its first request. Build them in a deploy step. |
| Work after the response | `host.run(() => ...)` instead of `ctx.waitUntil` | It counts as work, so the idle close never disconnects Mongoose under it. |

## Common errors and fixes

| Error | Cause | Fix |
|---|---|---|
| `Cannot perform I/O on behalf of a different request` | A connection kept in a plain Worker's global scope. | Run the app in a Durable Object, or connect per request. |
| `Cannot perform I/O on behalf of a different Durable Object` | Two objects in one isolate share Mongoose's default connection. | The owner rule above, or one `createConnection()` per object. |
| `MongooseServerSelectionError` or timeouts on connect | The cluster refuses the Worker's address, or the URI is wrong. | Allow `0.0.0.0/0` in Atlas Network Access; check the secret with `npx wrangler secret list`. |
| `MongoServerError: too many connections` | One connection set per isolate or per request. | A pool with a fixed number of objects. See [too many connections](/guides/mongodb-too-many-connections-serverless). |
| First request after a quiet period is slow | The object closed its idle connection and reconnects. | Expected; warm the pool from a cron trigger if it matters. |

## Next steps

- Follow [Move an existing app](/docs/existing-app), the step-by-step setup for a Mongoose, Express or Hono API.
- Read [how to connect MongoDB to Cloudflare Workers](/guides/mongodb-on-cloudflare-workers) for every option, including the driver-only client.
- See [Frameworks](/docs/frameworks) for Hono, Express and the MongoDB driver.

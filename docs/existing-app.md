---
title: "Move a Mongoose, Express or Hono app to Cloudflare Workers"
navTitle: Move an existing app
description: The recommended setup for an existing Mongoose, Express or Hono API on Cloudflare Workers. Run the whole app inside a pool of Durable Objects, keep every query unchanged, and get warm connections, load-aware routing, a wait queue instead of 503s, and objects that sleep when idle.
---

# Move an existing app

This is the recommended setup when you already have an API written with Mongoose, the MongoDB
driver, Express or Hono. Your routes, models and queries do not change: the whole app runs inside
a pool of Durable Objects, each with a warm MongoDB connection, and a small Worker in front routes
every request to the right object.

It suits apps with many routes and Mongoose features (hooks, `populate`, sessions, transactions):
none of them has to be rewritten, because the app keeps running next to its connection.

## Which path to choose

| You have | Use | Why |
|---|---|---|
| An existing app (Mongoose, Express, Hono, many routes) | **This guide**: the app runs inside the pool | Nothing in your code changes. Mongoose hooks, `populate`, sessions and transactions keep working, because the app runs next to its connection. |
| New code, or a Worker that only needs a few queries | The [database client](database-client.md) | One line, `mongoEdge(...).db('shop')`, from any Worker; no app inside an object. |

Both paths share the same pool, routing and admission. You can start here and move hot routes to
the database client later.

## How it fits together

```txt
request ─► Worker (stateless)                     Durable Objects ("shards")            MongoDB
           createPool(env.API_SHARD, …).fetch()   ────────────────────────────          ───────
             · shard-0 first; at medium load a     shard-0  host.serve(request, app) ──►  your
               growing share starts on shard-1     shard-1  (asleep until needed)         queries
             · every shard full: wait in a queue   shard-2  (asleep)
               instead of a 503                    admin    (its own object, never refused)
```

Each object holds the app and one MongoDB connection, closes the connection after a quiet minute,
and sleeps. With no traffic, nothing is awake and nothing is billed.

## 1. The Worker in front

The Worker only routes. Requests go to the pool; an admin panel gets its own object so player
traffic can never starve it.

```js
// src/worker.js
import { createPool, readPoolConfig } from 'mongo-edge-pool';
export { ApiShard } from './shard.js';

export default {
  async fetch(request, env) {
    const pool = createPool(env.API_SHARD, { ...readPoolConfig(env), prefix: 'shard' });
    const { pathname } = new URL(request.url);
    // The admin panel: one object outside the pool, served without admission.
    if (/^\/(admin|dash)(\/|$)/.test(pathname)) return pool.strip(await pool.object('admin').fetch(request));
    return pool.fetch(request);
  },
};
```

`pool.fetch` does the load balancing: `shard-0` takes everything while it is lightly loaded, a
growing share starts on the next shard at medium load, and when every shard is full the request
waits its turn in one shard's queue instead of getting a 503 (`waitWhenFull`, on by default). A
body over 1 MiB (an upload) is streamed to one shard, never buffered.

## 2. The Durable Object

Pick the version that matches how your app connects.

### A. Your app uses the default Mongoose connection (most existing apps)

`mongoose.connect()` and `mongoose.model()` keep one connection for the whole isolate. Cloudflare
may run several of your objects in one isolate, and it ties every socket to the object that opened
it: a second object using that connection fails with "Cannot perform I/O on behalf of a different
Durable Object". So the first object of an isolate owns the app and its connection, and any other
object there forwards its requests to it. Your models and queries stay as they are.

```js
// src/shard.js
import { DurableObject } from 'cloudflare:workers';
import mongoose from 'mongoose';
import { busyResponse, createIsolateOwner, createPoolHost, forwardHop, readPoolConfig } from 'mongo-edge-pool';
import app from './app.js'; // your existing Hono app (or any app with fetch) and models, unchanged
// Express: wrap it with httpServerHandler from 'cloudflare:node' (see Frameworks → Express).

// One host per isolate, like Mongoose's connection, used only by the isolate's owner.
let host = null;
// Which object of this isolate owns the connection (released when it closes on idle).
const owner = createIsolateOwner();
const hostFor = (env) =>
  (host ??= createPoolHost({
    open: () =>
      mongoose.connect(env.MONGODB_URI, {
        maxPoolSize: 8, // per object; see Sizing and cost
        minPoolSize: 0, // keep no socket you do not use, so the object can sleep
        autoIndex: false, // build indexes in a deploy step, not when an object wakes
      }),
    close: async () => {
      await mongoose.disconnect();
      if (owner.owner !== null) owner.release(owner.owner); // the next object to wake owns it, instead of waking this one
    },
    ...readPoolConfig(env), // POOL_IDLE_MS, POOL_MAX_INFLIGHT
    waitQueue: 8, // when every shard is full, queue up to 8 × maxInFlight here
    maxWaitMs: 10_000,
    busyBody: ({ request }) => ({ error: 'busy', requestId: request.headers.get('x-request-id') }), // your error format
  }));

export class ApiShard extends DurableObject {
  // Pool shards go through admission; named objects (admin) are never refused.
  pooled = !this.ctx.id.equals(this.env.API_SHARD.idFromName('admin'));

  async fetch(request) {
    return this.serveFor(request, this.pooled, 0);
  }

  /** Requests forwarded by another object of this isolate (RPC: only your bindings can call it). */
  async serveFor(request, pooled, hops) {
    const ownerId = owner.claim(this.ctx.id.toString()); // null: this object owns the connection
    if (ownerId === null) return hostFor(this.env).serve(request, () => app.fetch(request, this.env, this.ctx), { admit: pooled === true });
    const stub = this.env.API_SHARD.get(this.env.API_SHARD.idFromString(ownerId));
    // An owner evicted and now running elsewhere forwards again, at most MAX_FORWARD_HOPS (3) times.
    return forwardHop(hops, () => stub.serveFor(request, pooled, hops + 1), () => busyResponse({ active: 0, limit: 0 }));
  }
}
```

### B. Your app can take a connection per object

If your models can be registered on a connection you pass in, give each object its own with
`mongoose.createConnection()` (or a `MongoClient`). No owner rule is needed: the host is a field
of the object, and so is its connection. See [Frameworks](frameworks.md#mongoose).

## 3. Work after the response

Anything that keeps using MongoDB after the response is sent (a notification fan-out, an email,
an audit write) must count as work, or the idle close could close the connection under it:

```js
// In the owner, instead of ctx.waitUntil(promise):
hostFor(env).run(() => sendNotifications(match));
```

`host.run` waits for a close in progress, opens the connection if needed, and counts the task
until it settles. An alarm that touches the database runs the same way, through the owner.

## 4. Wrangler

```jsonc
{
  "main": "src/worker.js",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": { "bindings": [{ "name": "API_SHARD", "class_name": "ApiShard" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["ApiShard"] }],
  "vars": {
    "POOL_SIZE": "4",            // most shards that may wake; a ceiling, not always-on servers
    "POOL_LOCATION": "weur",     // next to your MongoDB cluster
    "POOL_IDLE_MS": "60000",     // close MongoDB and sleep after a quiet minute
    "POOL_MAX_INFLIGHT": "32",   // requests one shard runs at once before the next shard
    "POOL_BUSY_RATIO": "0.5",    // a shard counts as busy at 16 in flight
    "POOL_OVERFLOW_ATTEMPTS": "3"
  }
}
```

```sh
npx wrangler secret put MONGODB_URI
npx wrangler deploy
```

The request-level path needs no coordination at all: each shard reports its load on its replies,
and the Worker balances on them. One class, one binding.
Every variable, with where to find its value: [Environment variables](environment.md).

## Settings that matter

| Setting | Recommended | Why |
|---|---|---|
| `minPoolSize` | `0` | A socket kept open keeps the object awake and billed. |
| `maxPoolSize` | 8 per object | Your cluster sees at most objects × (maxPoolSize + monitoring). See [Sizing and cost](sizing-and-cost.md). |
| `autoIndex` | `false` | Index builds on wake slow the first request; run them in a deploy step. |
| `POOL_BUSY_RATIO` | `0.5` | The next shard wakes before players feel the queue. The ramp starts at 70% of it. |
| `waitQueue`, `maxWaitMs` | `8`, `10000` | Bursts wait instead of failing; past the queue or the wait, a 503 in your format. |
| Seeders, migrations | once per deployed version | An object wakes often; startup work should not run on every wake. |

## Check that it works

- **Server-Timing** on every response: `edge;desc="shard-1"` says which shard answered,
  `overflow;desc="2"` that a busy shard passed it on, `wait` that it queued, `queue;dur=` how long.
- **Idle close:** after `POOL_IDLE_MS` without requests, the host's `onEvent` reports
  `{ type: 'closed' }`; log it. The next request reconnects (about one connection setup).
- **No cross-object errors:** search your logs for "on behalf of a different Durable Object". With
  the owner rule there are none.
- **Under a burst**, callers get 200s (queued) and only past the queue a 503 in your error format
  with `Retry-After`. Before, every request past the shards' limits got a 503.

## What changes, and what does not

| Stays the same | Changes |
|---|---|
| Every route, model, hook, `populate`, `lean`, session and transaction | Where the app runs: in the pool objects, not in the Worker |
| Your error format (pass it as `busyBody`) | `mongoose.connect` moves into the host's `open`, with `minPoolSize: 0` |
| Your tests (they run the app as before) | Background work after a response goes through `host.run` |

## Related

- [Frameworks](frameworks.md): Hono, Express and the driver, one object at a time
- [Operations](operations.md): deploys, warming before a spike, troubleshooting
- [Sizing and cost](sizing-and-cost.md)
- [Architecture](architecture.md)

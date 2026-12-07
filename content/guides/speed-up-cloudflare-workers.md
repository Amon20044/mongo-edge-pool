---
title: "How to Speed Up Cloudflare Workers: 7 Practical Tips"
description: "Speed up Cloudflare Workers: place compute near your database, cache reads, reuse connections, run awaits in parallel, keep bundles small, stream and measure."
slug: speed-up-cloudflare-workers
audience: intermediate
keywords:
  - speed up cloudflare workers
  - cloudflare workers performance
  - cloudflare workers slow
  - cloudflare workers latency
  - smart placement
  - workers cache api
  - server-timing cloudflare
updated: 2026-12-07
readingMinutes: 9
faq:
  - question: "Why is my Cloudflare Worker slow?"
    answer: "Usually the Worker is fast but waits on something far away: a database in another region, a new database connection per request, or several sequential network calls. Measure each step with Server-Timing to find which one."
  - question: "Does Smart Placement make Workers faster?"
    answer: "It can, when your Worker makes several round trips to one back end. Smart Placement runs the Worker closer to that back end, so each round trip is shorter. It needs steady traffic from several locations to decide."
  - question: "Should I use the Cache API or KV in Workers?"
    answer: "Use the Cache API for responses you can cache per data center. Use KV for small values you want in every location and can accept being up to about 60 seconds stale. A library like LazyLayers can combine an in-memory layer with KV."
---

# How to speed up Cloudflare Workers

Most slow Workers are not slow at running code. They wait on something: a distant database, a new connection per request, or network calls made one after another. To speed up a Worker, put compute near your data, cache reads, reuse connections, run independent calls in parallel, keep the bundle small, stream large responses, and measure each step.

Each tip below says what to do, why it helps, and how, with a link to the Cloudflare docs.

## 1. Put compute close to your database

**What.** Run the code that talks to your database in the region where the database lives.

**Why.** Workers run near the user by default. If a request makes five database round trips and the database is 150 ms away, that is 750 ms of waiting. The same five trips from next door take a few milliseconds each. The distance between your code and your data matters more than the distance to the user.

**How.**

- For a Worker that calls a back end directly, turn on [placement](https://developers.cloudflare.com/workers/configuration/placement/). Smart mode lets Cloudflare run the Worker near the back end it calls most. If you know the back end's region, you can set a `region` or `host` instead.

  ```jsonc
  // wrangler.jsonc
  { "placement": { "mode": "smart" } }
  ```

  Smart Placement needs steady traffic from several locations, and its analysis can take up to 15 minutes.

- For a [Durable Object](https://developers.cloudflare.com/durable-objects/) that talks to a database, pass a [location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) when the object is first created. In MEP, set `POOL_LOCATION` to the hint nearest your MongoDB cluster, such as `weur` or `enam`.

- Do as much database work as possible inside one call, and return a combined result, instead of making many round trips from the Worker.

## 2. Cache reads

**What.** Keep copies of data you read often, so repeat requests skip the database.

**Why.** A cache hit in memory takes microseconds. A database query takes milliseconds plus network time. Caching also cuts load on the database.

**How.** Pick the layer that fits the data:

| Layer | Scope | Freshness | Good for |
|---|---|---|---|
| A variable in the isolate | One Worker instance | Until the instance is evicted | Small, hot, rarely changing data |
| [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) | One data center | You set the TTL | Whole HTTP responses |
| [Workers KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/) | Global | Changes can take 60 seconds or more to appear elsewhere | Read-heavy values that may be briefly stale |
| [LazyLayers](https://layerscache.com) | Memory, then KV or Redis | You set the TTL, and you invalidate on writes | Database reads behind `getOrSet` |

The Cache API is local to the data center that runs your Worker, so `cache.put` in Tokyo does not fill the cache in London. KV is global but eventually consistent, so do not use it where a read must see the latest write.

[LazyLayers](https://layerscache.com) (`lazy-layers-cache`) wraps these in one call: `getOrSet(key, loader)` checks memory, then KV, then runs your loader on a miss, and stops many concurrent misses from all hitting the database. Read [Cache MongoDB reads with LazyLayers](/guides/cache-mongodb-reads-with-lazylayers) for a full example.

## 3. Avoid a new database connection per request

**What.** Reuse warm database connections instead of opening one for every request.

**Why.** Opening a connection takes a TCP handshake, a TLS handshake, and authentication. Cloudflare measured about 300 ms of overhead per request for MongoDB from a plain Worker, and about 35 ms per query on a reused connection.

**How.**

- For PostgreSQL and MySQL, use [Hyperdrive](https://developers.cloudflare.com/hyperdrive/).
- For MongoDB, which Hyperdrive does not support, keep the client in a Durable Object. MEP (`mongo-edge-pool`) runs a pool of objects that keep warm connections, overflow to more objects under load, and close when idle. Start with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).

## 4. Run independent calls in parallel

**What.** Start network calls that do not depend on each other at the same time.

**Why.** Each `await` in a row adds its full latency. Three 50 ms calls in sequence take 150 ms. In parallel they take about 50 ms.

**How.** Use [`Promise.all`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/all):

```js
// Sequential: about 3 × latency
const user = await getUser(id);
const orders = await getOrders(id);
const prefs = await getPrefs(id);

// Parallel: about 1 × latency
const [user2, orders2, prefs2] = await Promise.all([getUser(id), getOrders(id), getPrefs(id)]);
```

Two limits apply. A Worker invocation can have [six connections waiting for response headers at once](https://developers.cloudflare.com/workers/platform/limits/), and extra ones queue. Each invocation also has a subrequest limit: 50 on the Free plan, and 10,000 by default on the Paid plan. Fewer, larger calls are often better than many small ones.

## 5. Keep your bundle and startup small

**What.** Ship less code, and do less work at module scope.

**Why.** A Worker must parse and run its global scope within a [1 second startup limit](https://developers.cloudflare.com/workers/platform/limits/), and larger bundles start more slowly.

**How.**

1. Check the size:

   ```sh
   npx wrangler deploy --outdir bundled/ --dry-run
   ```

2. Remove dependencies you do not need, and import only the parts of a library you use.
3. Move large static files to [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/), KV, or R2 instead of bundling them.
4. Create expensive objects lazily, on first use, instead of at import time. MEP's `hostFor(env)` pattern does this for the database client.

## 6. Stream large responses

**What.** Send the response as you produce it, instead of building it all in memory first.

**Why.** The user starts receiving data sooner, and the Worker holds less in memory.

**How.** Return a `Response` with a `ReadableStream` body. Workers support the [Streams API](https://developers.cloudflare.com/workers/runtime-apis/streams/):

```js
export default {
  async fetch() {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    (async () => {
      for (const chunk of ['{"items":[', '1,2,3', ']}']) await writer.write(encoder.encode(chunk));
      await writer.close();
    })();
    return new Response(readable, { headers: { 'content-type': 'application/json' } });
  },
};
```

When you proxy a `fetch()` response, return its body as is instead of calling `await response.text()`.

## 7. Measure every step

**What.** Record how long each part of a request takes.

**Why.** Without numbers, you optimize the wrong thing. A slow request is often one slow database query or one distant hop.

**How.**

- Add a [`Server-Timing`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Server-Timing) header. Browsers show it in the Network panel of developer tools:

  ```js
  const start = Date.now();
  const data = await loadData();
  const response = Response.json(data);
  response.headers.set('Server-Timing', `db;dur=${Date.now() - start}`);
  return response;
  ```

  MEP adds these entries for you: `edge` (the whole request and which object answered), `overflow` (a busy object refused and the request was retried), `object` (time inside the Durable Object and its location), and `queue`.

- Turn on [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) and log structured JSON, so you can filter by route or duration in the dashboard:

  ```jsonc
  // wrangler.jsonc
  { "observability": { "enabled": true } }
  ```

## Quick checklist

| Check | Tip |
|---|---|
| Is the code that queries the database in the database's region? | 1 |
| Do repeat reads hit a cache? | 2 |
| Does each request open a new database connection? | 3 |
| Are independent calls awaited one after another? | 4 |
| Is the bundle larger than it needs to be? | 5 |
| Are large responses buffered before sending? | 6 |
| Can you see each step's duration? | 7 |

## Next steps

- Read [Workers best practices](https://developers.cloudflare.com/workers/best-practices/) from Cloudflare.
- Set up warm MongoDB connections with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Add a cache with [LazyLayers](/guides/cache-mongodb-reads-with-lazylayers).
- Serve your Worker on your own domain with the [custom domain guide](/guides/cloudflare-custom-domain-for-workers).

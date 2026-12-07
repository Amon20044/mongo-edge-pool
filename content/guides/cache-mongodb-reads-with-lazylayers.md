---
title: "Cache MongoDB Reads on Cloudflare Workers with LazyLayers"
description: "Put LazyLayers getOrSet in front of a MEP pool: repeat reads come from memory or KV, fewer Durable Objects wake, and writes invalidate the keys they change."
slug: cache-mongodb-reads-with-lazylayers
audience: intermediate
keywords:
  - cache mongodb reads
  - mongodb cache cloudflare workers
  - cache aside pattern mongodb
  - lazy-layers-cache
  - lazylayers getOrSet
  - cloudflare kv cache mongodb
  - cache invalidation on write
updated: 2026-12-07
readingMinutes: 8
faq:
  - question: "How do I cache MongoDB queries on Cloudflare Workers?"
    answer: "Wrap the read in a cache-aside call. With LazyLayers, getOrSet(key, loader) returns the cached value from memory or Workers KV, and runs your loader, such as a request into the MEP pool, only on a miss. Invalidate the key after each write."
  - question: "Where should the cache sit: in the Worker or in the Durable Object?"
    answer: "In the Worker, in front of the pool. A hit there skips the Durable Object request entirely, so fewer objects wake and fewer queries reach MongoDB. A cache inside the object only saves the database query."
  - question: "Is Workers KV fresh enough for a cache?"
    answer: "For many reads, yes. KV is eventually consistent, and a change can take 60 seconds or more to appear in other locations. Read from the pool directly when a request must see the latest write."
  - question: "What is LazyLayers?"
    answer: "LazyLayers (npm lazy-layers-cache) is an open-source multi-layer cache for Node.js and Cloudflare Workers by the author of MEP. getOrSet reads memory, then Redis or Cloudflare KV, then your loader, with stampede protection and pattern invalidation."
---

# How to cache MongoDB reads on Cloudflare Workers with LazyLayers

To cache MongoDB reads on Workers, put a cache-aside layer in front of your MEP pool: [LazyLayers](https://layerscache.com) `getOrSet(key, loader)` returns a cached copy from memory or Workers KV, and only a miss sends a request into the pool. Writes go to the pool as usual and then invalidate the keys they changed.

The result is fewer requests to your Durable Objects, fewer objects awake, and less work for your database.

## What is cache-aside?

Cache-aside, also called lazy loading, is the most common caching pattern:

1. On a read, look in the cache first.
2. On a hit, return the cached value.
3. On a miss, load from the database, store the result in the cache, and return it.
4. On a write, update the database, then delete the cached copy so the next read loads fresh data.

LazyLayers' [cache-aside lesson](https://layerscache.com/docs/learn/cache-aside-pattern) covers the races to watch for.

## What is LazyLayers?

[LazyLayers](https://layerscache.com) (`lazy-layers-cache` on [npm](https://www.npmjs.com/package/lazy-layers-cache)) is an open-source, MIT-licensed, multi-layer cache for Node.js and Cloudflare Workers. It is a sister project of MEP, by the same author. Its source is on [GitHub](https://github.com/Amon20044/LazyLayers).

- `getOrSet(key, loader)` reads the nearest layer first: memory, then Redis or Cloudflare KV, then your loader.
- Concurrent callers for one key share one loader call, so a burst of misses does not become a burst of queries. This is called stampede protection.
- `invalidate(key)` and `invalidateByPattern('items:*')` clear stale copies.
- On Workers, import from `lazy-layers-cache/cloudflare`. The entry point is small and runs without Node-only dependencies.

## Why does it pair well with MEP?

MEP and LazyLayers solve different halves of the same problem:

| | MEP | LazyLayers |
|---|---|---|
| Job | Keep MongoDB connections warm and bounded | Avoid the query entirely when the answer is known |
| Runs in | Durable Objects | Your Worker |
| Saves | Connection setup, connection floods | Object requests, object wake-ups, database reads |

Every request that reaches the pool is a Durable Object request, and it may wake an object. Cloudflare bills Durable Objects for requests and for [the time they spend awake](https://developers.cloudflare.com/durable-objects/platform/pricing/). Because MEP wakes `pool-1` only while `pool-0` is busy, fewer requests reaching the pool means fewer objects awake at a peak. A cache hit in the Worker costs no object request, no object time, and no database work.

## Set it up

### 1. Install the packages

```sh
npm install mongo-edge-pool mongodb lazy-layers-cache
```

### 2. Add a KV namespace

Create a namespace:

```sh
npx wrangler kv namespace create CACHE
```

Add the binding next to your pool in `wrangler.jsonc`, with the ID the command prints:

```jsonc
{
  "name": "my-api",
  "main": "src/index.js",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "kv_namespaces": [{ "binding": "CACHE", "id": "<your-namespace-id>" }],
  "durable_objects": { "bindings": [{ "name": "POOL", "class_name": "PoolObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PoolObject"] }],
  "vars": { "POOL_LOCATION": "weur" }
}
```

### 3. Cache reads in the Worker, in front of the pool

Keep the `PoolObject` class from the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers). Change only the Worker's `fetch`:

```js
import { createPool, readPoolConfig } from 'mongo-edge-pool';
import { CloudflareWorkerCache, CloudflareWorkerMemoryStore } from 'lazy-layers-cache/cloudflare';

// A small in-memory layer, reused while this isolate stays alive.
const l1 = new CloudflareWorkerMemoryStore(1000);

export default {
  async fetch(request, env) {
    const pool = createPool(env.POOL, readPoolConfig(env));
    const url = new URL(request.url);

    // Create the cache inside the request, so it uses this request's KV binding.
    const cache = new CloudflareWorkerCache(env.CACHE, { prefix: 'shop:', ttlMs: 60_000, l1 });

    if (request.method === 'GET' && url.pathname === '/items') {
      try {
        const items = await cache.getOrSet('items:latest', async () => {
          // Runs only on a miss: one request into the MEP pool.
          const response = await pool.fetch(request);
          if (!response.ok) throw new Error(`pool answered ${response.status}`);
          return response.json();
        });
        return Response.json(items);
      } catch {
        return Response.json({ error: 'Try again shortly.' }, { status: 503 });
      }
    }

    if (request.method === 'POST' && url.pathname === '/items') {
      const response = await pool.fetch(request);
      // Invalidate only after the write succeeded.
      if (response.ok) await cache.invalidateByPattern('items:*');
      return response;
    }

    return pool.fetch(request);
  },
};
```

What happens on each request:

1. The first `GET /items` misses memory and KV. The loader sends the request into the pool. `pool-0` runs the query on its warm client, and the result is stored in memory and KV.
2. Later `GET /items` requests in the next 60 seconds are served from memory in the same isolate, or from KV elsewhere. No object is called.
3. A `POST /items` goes to the pool. When it succeeds, `invalidateByPattern('items:*')` deletes the cached lists, so the next read loads fresh data.

## Choose keys and TTLs

- **Put every input in the key.** A query for page 2 of tenant 42 needs a key such as `tenant:42:items:page:2`. Two different queries must never share a key.
- **Group keys by prefix.** A shared prefix lets one `invalidateByPattern('tenant:42:*')` clear a family of keys after a write.
- **Encode untrusted parts.** If a user controls part of the key, encode it so a `*` cannot widen a pattern deletion.
- **Match the TTL to how often data changes.** A product list might take 60 seconds. A user's balance should not be cached in KV at all.

## Know the limits

- **KV is eventually consistent.** Cloudflare says a change can take [60 seconds or more](https://developers.cloudflare.com/kv/concepts/how-kv-works/) to appear in other locations. Read from the pool directly when a request must see its own write.
- **The memory layer is per isolate.** Cloudflare can evict an isolate at any time, and each isolate's memory copy ages out on its own TTL. LazyLayers does not push invalidations into other isolates' memory on Workers.
- **Stampede protection on KV is local.** KV has no atomic lease, so concurrent misses are merged within one cache object, not across every location. LazyLayers offers Durable Object based [coordination](https://layerscache.com/docs/setups/coordination) when that matters.
- **Pattern deletion scans keys.** On Workers it scans up to 400 keys per call by default. Keep patterns narrow.
- **Cached responses skip MEP's `Server-Timing`.** A hit never reaches an object, so there is no `edge` or `object` entry. Add your own timing if you need it.

The [LazyLayers Cloudflare KV guide](https://layerscache.com/docs/setups/cloudflare-kv) covers Queue-based invalidation, compression, and KV cost in depth.

## What does it save?

For a read-heavy route, most requests become cache hits. Each hit saves:

- One Durable Object request.
- The object's time spent on that request, and possibly a wake-up of `pool-1` or later objects during a peak.
- One MongoDB query, and the connection it would have used.

The exact saving depends on your hit rate, TTLs, and traffic shape. Measure it: compare the number of pool requests and `overflow` entries in `Server-Timing` before and after. Remember that KV has its own [per-operation pricing](https://developers.cloudflare.com/kv/platform/pricing/), and an in-memory hit avoids that too.

## Next steps

- Read the [LazyLayers documentation](https://layerscache.com/docs) and its [quickstart](https://layerscache.com/docs/quickstart).
- Learn the basics in LazyLayers' free [caching course](https://layerscache.com/docs/learn).
- Size the pool behind the cache with [Sizing and cost](/docs/sizing-and-cost).
- See more ways to cut latency in [How to speed up Cloudflare Workers](/guides/speed-up-cloudflare-workers).

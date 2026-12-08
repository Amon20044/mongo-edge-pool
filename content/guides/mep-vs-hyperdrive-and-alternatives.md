---
title: "MEP vs Hyperdrive and Alternatives for Databases on Workers"
description: "Hyperdrive pools PostgreSQL and MySQL, not MongoDB. Compare MEP, Hyperdrive, per-request connects, a VM proxy and containers on latency, cost, limits and fit."
slug: mep-vs-hyperdrive-and-alternatives
audience: advanced
keywords:
  - hyperdrive mongodb
  - hyperdrive alternative
  - mongo-edge-pool vs hyperdrive
  - mongodb proxy cloudflare workers
  - cloudflare containers mongodb
  - database connection pooling cloudflare
  - durable objects vs hyperdrive
updated: 2026-12-07
readingMinutes: 9
faq:
  - question: "Is MEP a replacement for Hyperdrive?"
    answer: "Only for MongoDB. Hyperdrive supports PostgreSQL and MySQL, with global pooling and query caching, and is the better choice for those databases. MEP fills the gap for MongoDB, which Hyperdrive does not support."
  - question: "What is the cheapest way to use MongoDB from Cloudflare Workers?"
    answer: "For low traffic, a new client per request costs nothing extra but adds about 300 ms per request. MEP adds Durable Object charges only while objects are awake, and idle objects hibernate, so light traffic usually stays within the included usage."
  - question: "Should I run a MongoDB API on a VM instead?"
    answer: "A VM or long-running server near the database gives you an ordinary connection pool and full control, but you run, patch and scale it yourself, and it costs money while idle. Choose it when you already operate servers or need long-running work."
---

# MEP vs Hyperdrive and other options for databases on Workers

If your database is PostgreSQL or MySQL, use Hyperdrive: it is Cloudflare's managed pool with query caching. If your database is MongoDB, Hyperdrive does not apply, and your realistic choices are a new connection per request, a long-running proxy you operate, a container, or a pool of Durable Objects such as MEP. This page compares them fairly, including where MEP is the wrong choice.

## The options

| | What it is |
|---|---|
| **MEP** (`mongo-edge-pool`) | An open-source library. Durable Objects hold warm MongoDB clients. Objects wake in order under load and hibernate when idle. |
| **Hyperdrive** | A Cloudflare service that pools database connections near your database and caches popular queries. [PostgreSQL and MySQL only](https://developers.cloudflare.com/hyperdrive/). |
| **Per-request connect** | The Worker creates a `MongoClient`, connects, queries, and discards it for every request. |
| **VM-based proxy** | A Node.js API server you run on a virtual machine near the database. Workers call it over HTTPS. |
| **Driver in a container** | Your Node.js API in a container, for example [Cloudflare Containers](https://developers.cloudflare.com/containers/), started on demand and controlled from a Durable Object. |

## Comparison table

| | MEP | Hyperdrive | Per-request connect | VM-based proxy | Driver in a container |
|---|---|---|---|---|---|
| Supports MongoDB | Yes | No | Yes | Yes | Yes |
| Supports PostgreSQL and MySQL | Possible with any client that has open and close, but Hyperdrive fits better | Yes | Yes | Yes | Yes |
| Warm connections | Yes, per awake object | Yes | No | Yes | Yes, while running |
| Typical extra latency per query | Worker to object hop, plus object to database | Small; pooled near the database | About 300 ms connection setup per request | Worker to server hop | Worker to container hop |
| Bounded database connections | Yes, objects × pool size | Yes, per configuration limit | No | Yes, by your server's pool | Yes, by your instances' pools |
| Query caching built in | No; add [LazyLayers](https://layerscache.com) | Yes | No | Up to you | Up to you |
| Scales to zero | Yes, idle objects close and hibernate | Managed service | Yes | No, unless you build it | Yes, with an inactivity timeout |
| Backpressure | Refusal before work, retry on next object | Managed by the service | None | Up to you | Up to you |
| Servers you operate | None | None | None | One or more | None, but you build and ship an image |
| Plan | Workers Free or Paid | Free and Paid | Any | Your cloud provider | Workers Paid |
| Code you write | A Durable Object class and a few lines | A binding; your SQL driver | A few lines | A whole API service | A container image and a Durable Object |

Latency numbers depend on distances and on your queries. Cloudflare's MongoDB guide reports about 300 ms of connection overhead per request without reuse, and about 35 ms per query with a warm Durable Object connection. Measure your own setup with `Server-Timing`.

## Option by option

### Hyperdrive

[Hyperdrive](https://developers.cloudflare.com/hyperdrive/) keeps a pool of connections to your origin database, and caches popular read queries. Your Worker connects with a normal PostgreSQL or MySQL driver. It limits connections to your origin per configuration, for example about 20 on Free and up to 1,500 on Paid, according to its [limits page](https://developers.cloudflare.com/hyperdrive/platform/limits/).

**Choose it when** your database speaks PostgreSQL or MySQL. It is managed, needs no Durable Objects, and includes caching.

**It does not fit** MongoDB. Cloudflare's [MongoDB guide](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/) says Hyperdrive supports only the PostgreSQL and MySQL wire protocols, and recommends a Durable Object for MongoDB.

### MEP

MEP runs a pool of [Durable Objects](https://developers.cloudflare.com/durable-objects/). Each awake object holds one `MongoClient`. The Worker routes requests to `pool-0` first, and to later objects only while earlier ones are busy. A full object refuses with `503` before any work runs, so the Worker can retry a write safely on the next object. After `idleMs` with no work, an object closes MongoDB and can hibernate.

**Choose it when** you use MongoDB with the official driver or Mongoose, you want no servers to run, and your traffic varies, so scale to zero matters.

**Watch out for:**

- **An extra hop.** Each request goes Worker to object, then object to database. Put the objects near the database with `POOL_LOCATION`.
- **Single-threaded objects.** CPU-heavy handlers slow every request on that object. Keep handlers I/O bound.
- **Cold reconnects.** The first request after an idle close pays for a new connection. Call `pool.warm()` before known spikes.
- **Deploy overlap.** Busy objects can run old code for a few minutes after a deploy. Count two copies of the pool in your connection budget.
- **No built-in query cache.** Pair it with a cache such as [LazyLayers](/guides/cache-mongodb-reads-with-lazylayers).

### Per-request connect

The Worker opens a new `MongoClient` for every request. It is the shortest code and needs no Durable Objects.

**Choose it when** traffic is low and about 300 ms of extra latency is acceptable, such as an internal tool or a cron job.

**It does not fit** an API with real traffic. Every request pays the connection cost, and the number of connections grows with concurrency. Read [why serverless apps hit "too many connections"](/guides/mongodb-too-many-connections-serverless).

### VM-based proxy

You run an ordinary API server, for example Node.js with Express, on a virtual machine in the same region as your database. It keeps a normal driver pool. Workers call it over HTTPS.

**Choose it when** you already operate servers, need long-running work such as change streams, or want full control of the runtime.

**Watch out for:** you patch, monitor, and scale the server yourself; it costs money while idle; it is a single region unless you build more; and you must secure the HTTP link between Workers and the server.

### Driver in a container

You package your API as a container image and run it with [Cloudflare Containers](https://developers.cloudflare.com/containers/), which start on demand and are controlled from a Durable Object. Inside, the driver behaves as it does on any server.

**Choose it when** your code needs a full Linux environment, native modules, or more memory and CPU than a Durable Object offers, and you are on the Workers Paid plan.

**Watch out for:** container start-up time after it sleeps, building and shipping images, and [container pricing](https://developers.cloudflare.com/containers/platform/pricing/), which differs from Durable Object pricing.

## Cost at a glance

| Option | You pay for |
|---|---|
| MEP | Durable Object requests and the time objects are awake. An always-awake object is about $4 per month at the paid duration rate, before included usage. Idle objects hibernate and cost nothing for duration. See [Sizing and cost](/docs/sizing-and-cost). |
| Hyperdrive | See [Hyperdrive pricing](https://developers.cloudflare.com/hyperdrive/platform/pricing/). |
| Per-request connect | Worker requests and CPU only, plus database load from many connections. |
| VM-based proxy | The VM around the clock, plus its operation. |
| Driver in a container | Container resources while running. |

In every option, the database tier is usually the largest cost. A design that bounds connections can let you stay on a smaller tier.

## Which should you choose?

1. **Is your database PostgreSQL or MySQL?** Use Hyperdrive.
2. **Is it MongoDB with low, occasional traffic?** A per-request connect is fine.
3. **Is it MongoDB with real or spiky traffic, and you want no servers?** Use MEP, and add LazyLayers for read-heavy routes.
4. **Do you need long-running work, native modules, or heavy CPU next to the database?** Use a container or a server you operate, and consider MEP for the request path.

## Next steps

- Set up MEP with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Read MEP's [Architecture](/docs/architecture) for its invariants and trade-offs.
- Learn [how Durable Objects hold connections](/guides/durable-objects-for-database-connections).
- Review [Benchmarks](/docs/benchmarks) for measured latency.
- Compare poolers across databases in [PgBouncer vs Hyperdrive vs MEP](/guides/database-connection-poolers-compared).
- Running Mongoose? Read [Mongoose on Cloudflare Workers](/guides/mongoose-on-cloudflare-workers).

---
title: "Hyperdrive for MongoDB? Connection Pooling on Cloudflare Workers"
description: "Cloudflare Hyperdrive doesn't support MongoDB. MEP gives MongoDB the same thing on Workers: warm, pooled connections in Durable Objects. Compare the options here."
slug: hyperdrive-for-mongodb
audience: intermediate
keywords:
  - hyperdrive for mongodb
  - hyperdrive mongodb
  - does hyperdrive support mongodb
  - mongodb connection pooling cloudflare workers
  - mongodb serverless driver
  - planetscale serverless driver mongodb
  - prisma accelerate alternative mongodb
  - atlas data api alternative
  - mongodb edge connection pool
updated: 2026-12-07
readingMinutes: 6
faq:
  - question: "Is there a Hyperdrive for MongoDB?"
    answer: "Not from Cloudflare. Hyperdrive supports only PostgreSQL and MySQL. MEP (mongo-edge-pool) is an open-source library that does the same job for MongoDB on Cloudflare Workers: it keeps warm, pooled connections in Durable Objects and shares them across requests."
  - question: "Does Cloudflare Hyperdrive support MongoDB?"
    answer: "No. Cloudflare's MongoDB guide says Hyperdrive only supports the PostgreSQL and MySQL wire protocols, and recommends a Durable Object to keep a MongoDB connection between requests. MEP builds that Durable Object pattern into a pool."
  - question: "Is there a serverless driver for MongoDB like PlanetScale's or Neon's?"
    answer: "Not an official HTTP driver for Atlas today: the Atlas Data API, which served that role, has been retired. The official MongoDB Node.js driver runs on Workers with the nodejs_compat flag, and MEP keeps its connections warm in Durable Objects."
  - question: "What replaces Prisma Accelerate for MongoDB on Workers?"
    answer: "Prisma's docs say Accelerate retires on December 1, 2026 for databases outside Prisma Postgres, and suggest connecting directly for MongoDB. On Cloudflare Workers, MEP gives a direct MongoDB connection pooling and a fixed connection count without a hosted proxy."
---

# Hyperdrive for MongoDB

Cloudflare Hyperdrive doesn't support MongoDB; it pools PostgreSQL and MySQL connections only. MEP (`mongo-edge-pool`) does the same job for MongoDB on Cloudflare Workers: it keeps warm MongoDB connections in a pool of Durable Objects, shares them across requests, and closes them when traffic stops.

This page explains what Hyperdrive does, why MongoDB needs something else, and how MEP and the other options compare.

## What does Hyperdrive do?

[Hyperdrive](https://developers.cloudflare.com/hyperdrive/) sits between your Worker and a PostgreSQL or MySQL database. It keeps a pool of open connections near the database, so a Worker skips the slow connection setup, and it caches popular read queries. Your Worker uses a normal driver such as `pg` or `mysql2`.

That's the pattern MongoDB users want too: no setup on every request, a fixed number of connections to the database, and nothing to run yourself.

## Why doesn't Hyperdrive work with MongoDB?

Hyperdrive speaks the PostgreSQL and MySQL wire protocols. MongoDB uses its own protocol, so Hyperdrive can't pool it. Cloudflare's [MongoDB guide](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/) says so directly, and recommends a [Durable Object](https://developers.cloudflare.com/durable-objects/) to keep a MongoDB connection open between requests. It reports about 300 ms of connection overhead per request without one, and about 35 ms per query with one.

## How does MEP give MongoDB a Hyperdrive-style pool?

MEP turns Cloudflare's single Durable Object pattern into a pool:

| | Hyperdrive (PostgreSQL, MySQL) | MEP (MongoDB) |
|---|---|---|
| Warm connections | Pooled near your database | Held in Durable Objects placed near your database with `POOL_LOCATION` |
| Connections to the database | Capped by configuration | Capped by `POOL_SIZE` × `maxPoolSize` |
| Scaling | Managed | Objects wake in order under load: `pool-0` first, the next only when the one before is busy |
| When traffic stops | Managed | Each object closes its connection after a quiet minute and hibernates |
| Overload | Managed | A full object refuses before running, so the Worker retries safely on the next one |
| Query caching | Built in | Add a cache such as [Lazy Layers](https://layerscache.com) |
| What you run | A binding | A Durable Object class and a few lines of code |

Your code keeps using the official `mongodb` driver or Mongoose. The only change is that database work runs inside the pool object. See [Get started](/docs/get-started) for the steps.

## What about PlanetScale, Neon and Prisma Accelerate?

Other databases solve the same edge problem in other ways:

- **PlanetScale serverless driver.** [`@planetscale/database`](https://planetscale.com/docs/tutorials/using-the-serverless-driver) sends MySQL queries over HTTPS instead of a TCP socket. It works only with PlanetScale's MySQL databases, and Cloudflare recommends Hyperdrive for PlanetScale on Workers.
- **Neon serverless driver.** Sends PostgreSQL queries over HTTP or WebSockets. PostgreSQL only.
- **Prisma Accelerate.** A hosted connection pool and cache for Prisma ORM. Prisma's [docs](https://www.prisma.io/docs/accelerate) say it retires on December 1, 2026 for databases outside Prisma Postgres, and suggest connecting directly for MongoDB.
- **MongoDB Atlas Data API.** An HTTPS API for Atlas. MongoDB has deprecated and retired it, so new projects can't rely on it.

None of these is a pooled, low-latency path for MongoDB on Workers. The two that remain are connecting on every request, which costs about 300 ms each time, or holding the connection in a Durable Object, which MEP does for you.

## When should you use something else?

- **Your database is PostgreSQL or MySQL.** Use Hyperdrive. It's managed and includes caching.
- **Traffic is very low.** Connecting on every request is simpler and adds no Durable Object charges, if about 300 ms per request is acceptable.
- **You need long-running work, such as change streams.** Run a server or a [container](https://developers.cloudflare.com/containers/) near the database.

For a full comparison, including a VM proxy and containers, read [MEP vs Hyperdrive and alternatives](/guides/mep-vs-hyperdrive-and-alternatives).

## Next steps

- [Get started](/docs/get-started): add MEP to a Worker in four steps.
- [How to connect MongoDB to Cloudflare Workers](/guides/mongodb-on-cloudflare-workers): every option, with code.
- [Configuration](/docs/configuration): MEP's battle-tested defaults and how to change them.
- [Benchmarks](/docs/benchmarks): measured differences, and their limits.
- [PgBouncer vs Hyperdrive vs MEP](/guides/database-connection-poolers-compared): how the three poolers differ, and which to pick.

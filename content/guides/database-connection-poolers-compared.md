---
title: "PgBouncer vs Hyperdrive vs MEP: Connection Poolers Compared"
description: "How PgBouncer, Cloudflare Hyperdrive and MEP pool database connections, which databases each supports, who runs it, and which to pick for serverless and Workers."
slug: database-connection-poolers-compared
audience: advanced
keywords:
  - pgbouncer vs hyperdrive
  - connection pooler comparison
  - mongodb connection pooler
  - pgbouncer for mongodb
  - serverless connection pooling
  - hyperdrive alternative mongodb
  - database connection pooling serverless
updated: 2026-12-08
readingMinutes: 7
faq:
  - question: "Is there a PgBouncer for MongoDB?"
    answer: "Not in the same form. PgBouncer speaks the PostgreSQL protocol only, and MongoDB drivers pool connections inside each application process instead. For serverless platforms, where processes are short-lived, you pool in something long-lived: a server you run, or on Cloudflare Workers a pool of Durable Objects such as MEP."
  - question: "Should I use Hyperdrive or PgBouncer with Cloudflare Workers?"
    answer: "For PostgreSQL or MySQL on Workers, Hyperdrive: it is managed by Cloudflare, keeps connections warm near your database and caches reads. A Worker talking to PgBouncer still sets up a new connection to PgBouncer on each request."
  - question: "Does Hyperdrive support MongoDB?"
    answer: "No. Hyperdrive supports the PostgreSQL and MySQL protocols. For MongoDB on Workers, keep connections in Durable Objects; MEP does that as a pool that scales to zero."
---

# PgBouncer vs Hyperdrive vs MEP: connection poolers compared

PgBouncer is a pooler you run as a server for PostgreSQL; Cloudflare Hyperdrive is a managed pooler with a read cache for PostgreSQL and MySQL on Workers; MEP (`mongo-edge-pool`) is a pool of Durable Objects for MongoDB on Workers. They solve the same problem, keeping a few database connections warm and shared by many short requests, for different databases and in different places.

## The problem every pooler solves

Opening a database connection costs TCP, TLS and authentication round trips, and the database limits how many connections it accepts. Serverless code makes both worse: many short-lived instances each want their own connection, and none lives long enough to reuse one. A pooler keeps a fixed set of connections open somewhere long-lived and lends them to requests. See [What is connection pooling?](/guides/what-is-connection-pooling) for the basics.

## At a glance

| | PgBouncer | Hyperdrive | MEP |
|---|---|---|---|
| Databases | PostgreSQL | PostgreSQL, MySQL | MongoDB |
| Where it runs | A server or container you operate, near the database | Cloudflare's network, managed | Durable Objects in your Cloudflare account, placed near the database |
| How your code reaches it | Connect to it as if it were PostgreSQL | A Worker binding with your usual driver | `mongoEdge(...).db()` from a Worker, or your whole app inside the pool |
| Read cache | No | Yes | No (add one, for example [Lazy Layers](/guides/cache-mongodb-reads-with-lazylayers)) |
| When traffic stops | Keeps running, and costs what the server costs | Managed | Each object closes its connection and hibernates; nothing is billed for duration |
| Under overload | Clients wait for a pooled connection, up to its timeouts | Managed | A full object refuses before running; calls move to the next object or wait in a bounded queue |
| Who operates it | You | Cloudflare | Cloudflare runs the objects; the code is an npm package you deploy |

## PgBouncer

[PgBouncer](https://www.pgbouncer.org/) is a lightweight PostgreSQL connection pooler. Clients connect to it as if it were the database, and it hands their work to a smaller set of server connections. Its pooling mode decides when a server connection goes back to the pool:

- **Session:** at the end of the client's session. Safe for every feature, but saves the least.
- **Transaction:** at the end of each transaction. The common choice for web apps; session state such as `SET` or advisory locks does not carry across transactions.
- **Statement:** after each statement. Multi-statement transactions are not allowed.

It is a good fit when you already run servers next to PostgreSQL. On Workers it helps less: each request still opens its own connection to PgBouncer, so the setup cost moves but does not go away.

## Hyperdrive

[Hyperdrive](https://developers.cloudflare.com/hyperdrive/) is Cloudflare's managed pooler for Workers. Your Worker uses a normal PostgreSQL or MySQL driver through a binding; Hyperdrive keeps connections warm near your database, so the Worker skips the setup, and it caches popular read queries. If your database is PostgreSQL or MySQL and your code runs on Workers, start here.

It does not speak MongoDB's protocol. See [Hyperdrive and MongoDB](/guides/hyperdrive-for-mongodb).

## MEP

MongoDB has no PgBouncer-style proxy: its drivers pool connections inside each application process (`maxPoolSize`), which assumes a process that lives for a long time. On Workers, the long-lived thing is a [Durable Object](/guides/durable-objects-for-database-connections). MEP keeps the MongoDB client there, as a pool:

- objects wake in order, `pool-0` first, the next only when the one before is busy;
- every object reports its load on its replies, so the Worker balances on it, and `pool-0` shares the whole pool's load and an optional global connection budget;
- a full object refuses before running anything, so moving a write to the next object is safe;
- idle objects close their connection and hibernate.

You keep the official `mongodb` driver or Mongoose. See [Get started](/docs/get-started), or [Move an existing app](/docs/existing-app) to run a whole Mongoose, Express or Hono app in the pool.

## Which one should you use?

- **PostgreSQL or MySQL on Workers:** Hyperdrive.
- **PostgreSQL from servers or containers you run:** PgBouncer, next to the database.
- **MongoDB on Workers:** MEP, or a new connection per request if about 300 ms per request is acceptable at your traffic.
- **MongoDB from long-running servers:** the driver's own pool; no extra pooler is needed.
- **Change streams or other connections held open for minutes:** a long-running server or a [Cloudflare Container](https://developers.cloudflare.com/containers/).

For MongoDB options beyond poolers, including a VM proxy and containers, read [MEP vs Hyperdrive and alternatives](/guides/mep-vs-hyperdrive-and-alternatives).

## Next steps

- Learn [how to connect MongoDB to Cloudflare Workers](/guides/mongodb-on-cloudflare-workers).
- Count your connections with [MongoDB "too many connections" in serverless apps](/guides/mongodb-too-many-connections-serverless).
- See the [benchmarks](/docs/benchmarks): connect per request against a shared client and the pool.

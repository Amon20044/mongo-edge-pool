---
title: "What Is Connection Pooling? A Beginner's Guide with Examples"
description: "Connection pooling keeps a few database connections open and reuses them, so requests skip the slow connect step. Learn how it works and why serverless is hard."
slug: what-is-connection-pooling
audience: beginner
keywords:
  - what is connection pooling
  - database connection pool
  - connection pooling explained
  - mongodb connection pool
  - connection pooling serverless
  - maxPoolSize
updated: 2026-12-07
readingMinutes: 7
faq:
  - question: "What is connection pooling in simple terms?"
    answer: "Connection pooling means opening a few database connections once and reusing them for many requests, instead of opening a new connection for every request. Reuse skips the slow setup work, so queries start sooner and the database handles fewer connections."
  - question: "Why is connection pooling hard in serverless?"
    answer: "Serverless functions do not keep a long-running process, so there is nowhere to keep a pool between requests. Each request may open its own connections, which adds latency and can flood the database."
  - question: "What is maxPoolSize in MongoDB?"
    answer: "maxPoolSize is the most connections a MongoDB driver keeps open to each server. The default is 100. When all of them are busy, the next operation waits for one to free up."
---

# What is connection pooling?

Connection pooling means you open a small number of database connections once, and reuse them for many requests instead of opening a new connection each time. Reuse skips the slow setup work, so your queries start sooner and your database deals with fewer connections.

This guide starts with an everyday picture, then explains the real mechanism, why serverless platforms make pooling hard, and how MEP solves it for MongoDB on Cloudflare Workers.

## An everyday analogy: the taxi stand

Picture an airport with no taxi stand. Each traveler phones for a car, waits for it to drive across town, gets in, and the car drives away empty after the trip. Every trip starts with a long wait.

Now picture a taxi stand. A few cars wait at the curb. You walk up, take the first free car, and go. When the trip ends, the car comes back to the stand for the next traveler. If every car is out, you wait in a short line, and the stand never sends more cars than the road can handle.

A connection pool is the taxi stand:

| Taxi stand | Connection pool |
|---|---|
| A car | A connection to the database |
| Calling a car from across town | Opening a new connection |
| Cars waiting at the curb | Idle connections in the pool |
| The line when every car is out | Requests waiting for a free connection |
| The stand's car limit | The pool's maximum size |

## What happens when you open a database connection?

A connection is a long-lived network link between your app and the database server. Before the first query can run, the client and server do several round trips:

1. **TCP handshake.** The two machines agree to talk.
2. **TLS handshake.** They set up encryption, so nobody can read the traffic.
3. **Authentication.** The server checks your username and password, or another credential.
4. **Server selection.** For a MongoDB replica set, the driver finds out which member is the primary and which are secondaries.

Each step is a round trip over the network. If your app and database are far apart, these trips add up. [Cloudflare measured](https://developers.cloudflare.com/workers/databases/third-party-integrations/mongodb/) about 300 ms of connection overhead per request for MongoDB from a Worker, against about 35 ms per query on a reused connection.

## How does a connection pool work?

A pool sits inside your database client. Here is what happens for each query:

1. Your code asks the pool for a connection.
2. If an idle connection exists, the pool hands it over at once.
3. If none is idle and the pool is below its maximum size, the pool opens a new one.
4. If the pool is at its maximum, the request waits until a connection is returned, or until a timeout.
5. When the query finishes, the connection goes back to the pool instead of closing.

The MongoDB Node.js driver does this for you. Its [connection pool settings](https://www.mongodb.com/docs/drivers/node/current/connect/connection-options/connection-pools/) include:

| Setting | What it controls |
|---|---|
| `maxPoolSize` | The most connections the pool keeps to each server. The default is 100. |
| `minPoolSize` | The fewest connections the pool keeps open, even when idle. |
| `maxConnecting` | How many new connections the pool can open at the same time. |
| `waitQueueTimeoutMS` | How long a request waits for a free connection before it fails. |

In a normal server app, you create one `MongoClient` when the process starts and share it everywhere. MongoDB gives the same advice for AWS Lambda: [create the client outside the handler](https://www.mongodb.com/docs/atlas/manage-connections-aws-lambda/), so warm invocations reuse it.

## Why does pooling help?

Pooling gives you three things:

- **Lower latency.** Most queries skip the handshakes and run on a warm connection.
- **Less load on the database.** Each connection uses memory on the server. Fewer connections leave more memory for your data.
- **A hard limit.** The pool caps how many connections one client can open, so a traffic spike cannot open thousands.

## Why is pooling hard in serverless?

Serverless means you deploy functions, and the platform runs them on demand. You do not manage servers. The catch is that the platform decides how long your code stays in memory.

On Cloudflare Workers, the problem is stricter than on most platforms. A Worker cannot reuse I/O objects, such as sockets, from one request in the next request. A pool created in one request is useless to the next one.

So a plain Worker can only do this:

1. A request arrives.
2. The Worker opens a new connection, with all four handshake steps.
3. It runs one or two queries.
4. The request ends, and the connection is thrown away.

When traffic rises, Cloudflare runs many copies of your Worker at once. Each copy opens its own connections, and the database can run out of connection slots. Read [why serverless apps hit "too many connections"](/guides/mongodb-too-many-connections-serverless) for how to count them.

For PostgreSQL and MySQL, Cloudflare offers [Hyperdrive](https://developers.cloudflare.com/hyperdrive/), a managed pool. Hyperdrive does not support MongoDB.

## How does MEP pool MongoDB connections on Workers?

MEP (`mongo-edge-pool`) moves the pool into [Durable Objects](https://developers.cloudflare.com/durable-objects/). A Durable Object is a small stateful server on Cloudflare with a unique name. It stays in memory between requests, so it can keep a `MongoClient` and its pool open.

Here is the flow:

1. Your Worker receives a request and forwards it to a pool object named `pool-0`.
2. `pool-0` runs your handler with its open `MongoClient`. The client's own pool reuses warm connections.
3. If `pool-0` is busy, the Worker sends new requests to `pool-1`, and so on. Extra objects wake only under load.
4. When an object has had no work for a while (60 seconds by default), it closes its client. With no open sockets, Cloudflare can let it hibernate, and it stops costing money.

Back to the taxi stand: MEP is a set of stands. The first stand serves everyone while it can. A second stand opens only when the line gets long, and each stand closes when nobody comes for a while.

Because each object holds at most `maxPoolSize` connections (8 with MEP's defaults), your database sees a bounded number of connections, however far your Workers scale. [Sizing and cost](/docs/sizing-and-cost) shows the formula.

## Key terms

| Term | Meaning |
|---|---|
| Connection | A long-lived network link between your app and the database. |
| Pool | A set of open connections that requests borrow and return. |
| Idle connection | An open connection that no request is using right now. |
| Serverless | A model where the platform runs your code on demand, and you manage no servers. |
| Durable Object | A Cloudflare server with a unique name that keeps state in memory between requests. |
| Hibernation | When Cloudflare removes an idle Durable Object from memory. It is not billed while hibernated. |

## Next steps

- Learn [what load balancing is](/guides/what-is-load-balancing), and how MEP spreads load across objects.
- Follow the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers) to set up a pool.
- Read MEP's [Architecture](/docs/architecture) page for the full request flow.
- Compare real poolers in [PgBouncer vs Hyperdrive vs MEP](/guides/database-connection-poolers-compared).

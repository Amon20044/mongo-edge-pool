---
title: "What Is Load Balancing? Round Robin to Progressive Overflow"
description: "Load balancing spreads requests across servers so none is overloaded. Learn round robin, least connections, power of two choices and MEP's progressive overflow."
slug: what-is-load-balancing
audience: beginner
keywords:
  - what is load balancing
  - load balancing algorithms
  - round robin load balancing
  - least connections
  - power of two choices
  - progressive overflow
  - durable objects load balancing
updated: 2026-12-07
readingMinutes: 8
faq:
  - question: "What is load balancing in simple terms?"
    answer: "Load balancing means sending each incoming request to one of several servers so that no single server gets overloaded. A load balancer chooses the server using a rule, such as taking turns or picking the least busy one."
  - question: "What is the difference between round robin and least connections?"
    answer: "Round robin sends requests to servers in turn, without looking at how busy they are. Least connections sends each request to the server with the fewest active requests, so slow requests do not pile up on one server."
  - question: "What is progressive overflow?"
    answer: "Progressive overflow fills the first server before using the next one. The next server only receives traffic while the earlier ones are busy. MEP uses it so that extra Durable Objects wake only under load, which keeps cost low."
  - question: "Why not spread requests evenly across Durable Objects?"
    answer: "Durable Objects are billed while they are awake. Spreading evenly keeps every object awake. Filling one object first keeps the fewest objects awake and lets the rest hibernate."
---

# What is load balancing?

Load balancing means sending each incoming request to one of several servers so that no single server is overloaded. A load balancer picks the server with a rule, such as taking turns, choosing the least busy server, or filling one server before using the next.

This guide explains the common rules with simple examples, then shows the rule MEP uses for MongoDB on Cloudflare Workers, called progressive overflow, and why it saves money.

## An everyday analogy: checkout lanes

A supermarket has four checkout lanes. Shoppers arrive at the exit and someone has to send each one to a lane. That person is the load balancer, the shoppers are requests, and the lanes are servers.

Different stores use different rules:

- Send shoppers to lanes 1, 2, 3, 4, 1, 2, and so on.
- Send each shopper to the lane with the shortest line.
- Look at two random lanes, and pick the shorter one.
- Keep only lane 1 open, and open lane 2 only when lane 1's line gets long.

Each rule is a real load balancing algorithm. The sections below walk through them.

## Round robin

Round robin sends requests to servers in turn. With three servers:

| Request | Server |
|---|---|
| 1 | A |
| 2 | B |
| 3 | C |
| 4 | A |
| 5 | B |

**Good:** it is simple, needs no information about the servers, and spreads load evenly when every request costs the same.

**Weak:** it ignores how busy a server is. If request 1 is slow, server A still gets request 4, even while B and C sit idle.

## Least connections

Least connections sends each request to the server with the fewest requests in progress.

1. Server A has 5 active requests, B has 2, and C has 4.
2. A new request arrives. The balancer picks B.
3. B now has 3. The next request also goes to B, because 3 is still the lowest.

**Good:** slow requests do not pile up on one server.

**Weak:** the balancer must know every server's current count. With many balancers, sharing those counts costs time and network traffic.

## Power of two choices

Power of two choices picks two servers at random and sends the request to the less busy of the two.

1. A request arrives. The balancer picks two random servers, for example A and C.
2. A has 5 active requests and C has 4.
3. The request goes to C.

**Good:** it gets close to least connections in practice, but each balancer only checks two servers. It works well when many balancers make choices independently, because they do not all rush to the same "least busy" server at once.

**Weak:** it still keeps every server busy, which matters when idle servers could be switched off.

MEP's optional [admission module](https://github.com/Amon20044/mongo-edge-pool/blob/main/docs/admission.md) includes an `ExecutorRouter` that uses power of two choices for named executors.

## Comparing the rules

| Rule | Looks at load? | Information needed | Keeps all servers busy? | Good for |
|---|---|---|---|---|
| Round robin | No | None | Yes | Equal servers, equal requests |
| Least connections | Yes | Every server's count | Yes | Requests that vary in length |
| Power of two choices | Yes | Two servers' counts | Yes | Many independent balancers |
| Progressive overflow | Yes | Recent "busy" signals | No | Servers that cost money while awake |

## What is progressive overflow?

Progressive overflow fills the first server before using the next one. The next server only receives traffic while the earlier ones are busy. When traffic drops, the extra servers receive nothing and can shut down.

This is the rule MEP uses. Its servers are [Durable Objects](https://developers.cloudflare.com/durable-objects/), small stateful servers on Cloudflare that each hold a warm MongoDB connection. They are named `pool-0`, `pool-1`, `pool-2`, and so on.

### How a request finds an object

1. Your Worker receives a request and lists the pool objects in order: `pool-0`, `pool-1`, `pool-2`.
2. It moves any object that recently said it was busy to the end of the list.
3. It sends the request to the first object in the list.
4. The object checks how many requests it is running. If it has room, it runs the request and reports its load, for example `12/64`.
5. If it is full, it answers `503` (busy) **before running anything**. The Worker sends the same request to the next object. By default a request tries at most two objects (`POOL_OVERFLOW_ATTEMPTS`), then the caller gets the `503`.
6. When an object reports a load at or above 85% of its limit, or refuses a request, the Worker skips it for 2 seconds.

The "busy" signals are kept in each Worker instance's memory and cost nothing to share. A Worker instance that has not yet learned about a busy object may send it one request. That request is refused before it runs and is retried on the next object, so it is never lost.

### What it looks like under changing traffic

| Traffic | `pool-0` | `pool-1` | `pool-2` | `pool-3` |
|---|---|---|---|---|
| None | Asleep | Asleep | Asleep | Asleep |
| Light | Serving | Asleep | Asleep | Asleep |
| Busy | Near its limit | Serving the overflow | Asleep | Asleep |
| Spike | Near its limit | Near its limit | Serving the overflow | Asleep |
| Quiet again | Serving | Idle, then asleep | Idle, then asleep | Asleep |

An object goes back to sleep when it has had no work for `idleMs` (60 seconds by default). It closes its MongoDB connection first, because an open connection would keep it awake.

## Why does progressive overflow save money?

Cloudflare bills a Durable Object for [duration](https://developers.cloudflare.com/durable-objects/platform/pricing/): the time it spends in memory and unable to hibernate. Requests that run at the same time on one object share that duration. So the bill depends mostly on how many objects are awake, not on how many requests they serve.

Compare four objects serving light traffic:

| Strategy | Objects awake | Billed duration |
|---|---|---|
| Round robin over 4 objects | 4 | About 4 times one object |
| Progressive overflow | 1 | About one object |

There are two more benefits:

- **Warmer connections.** One busy object reuses its MongoDB connections much more than four quiet objects do.
- **Scale to zero.** With no traffic, no object is awake, and the pool costs nothing for duration.

The trade-off is that `pool-0` carries more load than the others. If `pool-0` refuses too often, raise `POOL_MAX_INFLIGHT`. See MEP's [Architecture](/docs/architecture) page for the full list of trade-offs.

## Key terms

| Term | Meaning |
|---|---|
| Load balancer | The part that picks which server gets each request. |
| Backpressure | A full server saying "not now" so callers slow down or go elsewhere. |
| Overflow | Sending a request to the next server because the first one is busy. |
| Hibernation | Cloudflare removing an idle Durable Object from memory. It is not billed while hibernated. |

## Next steps

- Learn [what connection pooling is](/guides/what-is-connection-pooling).
- Set up a pool with the [MongoDB on Cloudflare Workers guide](/guides/mongodb-on-cloudflare-workers).
- Choose `POOL_SIZE` and `POOL_MAX_INFLIGHT` with [Sizing and cost](/docs/sizing-and-cost).

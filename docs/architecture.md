---
title: "Architecture of a MongoDB pool on Durable Objects"
navTitle: Architecture
---

# Architecture

This page explains how mongo-edge-pool is built, the rules it never breaks, and the trade-offs it
makes. Read it before you change the pool, or when you need to reason about its behavior under load.

## Coordination layers

MEP coordinates work in three layers, all in your own Cloudflare account and all in one Durable
Object class. Only the first two are on the path of a query; the third is updated beside it.

```txt
Your Worker (stateless, many isolates)        Pool objects (Durable Objects)          MongoDB
──────────────────────────────────────        ──────────────────────────────          ───────
mongoEdge({ pool, uri }).db('shop')     RPC   defineMongoObject({ … })
  · orders the objects:                 ───►   · one MongoClient per object instance ──► query
    fill → ramp → weighted round robin          · refuses at its in-flight limit, or
  · overflows a refusal to the next             queues a call marked "wait" (bounded)
  · every object full: waits, round robin      · gate: lanes, adaptive limit, CoDel
  · hedges slow reads (5% budget)        ◄───  · reply + its load + its peers' load
                                                 │  heartbeat ≤ 1/s, only with traffic
                                                 ▼  (never on a query's path)
                                         pool-0, the pool's first object, also keeps
                                           · the pool table: every object's load (memory)
                                           · leases: a global connection budget (its SQLite)
```

| Layer | Runs in | Knows | Decides | Cost per query |
|---|---|---|---|---|
| Routing | Your Worker, one router per isolate and binding | Each object's load from replies, and every other object's load relayed from `pool-0` | Which object first, whether to spill, when to wait | O(size) to order the objects, at most `maxAttempts` calls |
| Admission and connection | Each pool object | Exactly how much work it runs and queues | Run, queue or refuse; when to close the connection | O(lanes) |
| Coordination | `pool-0`, beside its own queries | Every active object's load and lease | Permits per object | None: about one heartbeat per object per second, beside the queries |

The Worker layer can be wrong for a moment, because its view is a second or two old. The pool
object layer is always right, because it counts its own work. That is why a stale view costs at
most one refused attempt (microseconds, nothing ran), never an overloaded object.

## Pool coordination

The pool coordinates itself: object 0 of each pool (`pool-0`) hosts the pool table, and every other
object reports to it. There is no second class, binding or migration; `defineMongoObject` does it.

**What it holds.** One row per active pool object, in memory: its load (active, limit, queue
delay), its location and its lease. With a budget, leases are also written to `pool-0`'s own SQLite
storage, on grant and release only, so a restarted `pool-0` never grants the same permits twice.

**How it is updated.** After answering a query, a pool object sends `pool-0` a heartbeat
(`coordBeat`, one RPC) if a second has passed since its last one. `pool-0` updates its own row
locally, without an RPC. The heartbeat is not awaited by any query. Its reply holds the other
objects' load, which the object adds to its next replies, and its lease, which caps its gate.

**Why `pool-0`.** The router fills `pool-0` first and spills to the others only after it, so
whenever any object is busy, `pool-0` is almost always awake already: the table costs no extra
object, no extra wake and no extra duration. A heartbeat is in-memory work of a few microseconds.
While `pool-0` waits on MongoDB its event loop is free, so heartbeats interleave with its queries
instead of queueing behind them.

**Why not a MongoDB collection.** We measured a collection under the same load (see
[Benchmarks](benchmarks.md#pool-coordination-under-load)): it did not change a query's latency
either, because it is off the query's path too, but it costs every active pool object two database
commands per second on the cluster you are trying to protect. A heartbeat touches nothing on your
cluster. The table is only meaningful for seconds, so it lives in memory; the leases must survive a
restart, so they live in Durable Object storage.

**When it sleeps.** Heartbeats flow only while pool objects have traffic. Nothing sets an alarm or
holds a connection for coordination, so when the pool goes idle every object, `pool-0` included,
closes its connection and leaves memory. With no traffic, nothing runs and nothing is billed for
duration.

**When it fails.** Queries never wait for it. A pool object whose heartbeat to `pool-0` fails keeps
its last lease and its last view of its peers, retries after 1, 2, 4 … up to 30 seconds, and reports
`degraded: true` in its stats. The pool keeps serving; during the outage, objects that never got a
lease run without the budget.

## Components

The `db` client is built from lower-level parts, which you can also use directly to pool any
TCP database behind HTTP routes:

| Component | Runs in | Responsibility |
|---|---|---|
| `createPool` | Your Worker | Picks a pool object for each request, retries on the next object when one refuses, and removes the pool's internal headers from the response. |
| Overflow router | Your Worker, one per isolate | Remembers which objects recently reported they were busy, and for how long to skip them. |
| `createPoolHost` | Your Durable Object, one per object instance | Owns the database client, admits or refuses each request, counts work in flight, and closes the client when the object is idle. |
| Idle shutdown | Inside the host | Arms a timer when the last piece of work ends, cancels it when new work arrives, and closes the client when it fires. |
| Connection | Inside the host | Opens the client once, even when many requests ask at the same time, and does not cache a failed open. |

The Worker side holds no shared state. Each Worker isolate learns about busy objects only from the
responses it receives. The Durable Object side always makes the final decision about whether a
request runs.

## Request flow (lower-level HTTP API)

1. The Worker calls `pool.fetch(request)`.
2. The router lists the pool objects in order: `pool-0`, `pool-1`, and so on. It moves objects with a
   fresh busy hint to the end of the list.
3. The Worker sends the request to the first object in the list.
4. The object's host checks its in-flight count against `maxInFlight`:
   - If there is room, it counts the request, runs your handler with the open client, and adds
     `x-edge-pool-load: active/limit` to the response.
   - If it is full, it returns `503` with `x-edge-pool-busy: 1` **before your handler runs**.
5. The router records the load from the response. A load at or above `busyRatio`, or a refusal,
   becomes a busy hint that lasts `hintTtlMs`.
6. If the object refused and attempts remain (`maxAttempts`), the Worker sends the same request to
   the next object in the list.
7. The Worker removes the `x-edge-pool-*` headers and adds `Server-Timing` entries.

## Invariants

These rules hold in every code path. Tests cover each one.

**A refusal happens before any work.** The host decides admission before it calls your handler, so a
refused request has had no effect on the database. This is what makes it safe to retry a write on
the next object.

**One client per object, never per isolate.** Create the host as a field of your Durable Object
class, never at module scope. Several Durable Objects can share an isolate, but Cloudflare ties
sockets to the object that opened them: an object that used another object's client would fail with
"Cannot perform I/O on behalf of a different Durable Object". MEP's end-to-end test runs in workerd
to keep this true.

**No work runs on a closing client.** While an idle close is in progress, `ready()` makes new
requests wait. When the close finishes, the next request opens a new client.

**Nothing keeps a sleeping object awake.** After an idle close, the host leaves no open sockets and
no pending timers, so Cloudflare can hibernate the object.

**Configuration never throws.** `readPoolConfig` replaces an invalid value with its default and
reports it in `warnings`. A typo in a variable cannot stop your Worker.

## Why objects wake in order

A pool could spread requests evenly over every object. mongo-edge-pool fills `pool-0` first instead,
for three reasons:

- **Cost.** An awake object is billed for its duration. Filling one object before waking the next
  keeps the number of awake objects as low as the traffic allows.
- **Warm connections.** One busy object reuses its connections far more than four quiet objects.
- **Scale to zero.** Objects at the end of the list receive no traffic once the load drops, so their
  idle timers fire and they go back to sleep.

## Trade-offs

| Choice | What you gain | What it costs |
|---|---|---|
| Routing state per isolate, refreshed by every reply | No extra requests on a query's path. | A new isolate can send one call to a busy object before it learns. That call is refused (nothing ran) and moves on. |
| `pool-0` coordinates the pool | Every isolate sees the whole pool's load; an exact global budget; one place to read the pool's state (`pool-0`'s `stats().pool`); one class to bind. | About one heartbeat per active object per second to `pool-0`. CPU-heavy work on `pool-0` delays them, and a restart of `pool-0` rebuilds the table from the next heartbeats (about a second); leases come back from its storage. |
| Admission in the object | Exact limits; a refusal means nothing ran, so moving a write is safe. | A refused attempt adds one round trip between the Worker and the object. |
| Waiting when every object is full | Bursts are served instead of refused. | Calls wait up to their deadline; the queue per object is bounded (`waitQueue`), so a long overload still ends in `MongoEdgeBusyError`. |
| Fill first, then ramp, then round robin | Few awake objects and warm connections at low load; even spread at high load. | `pool-0` carries more load than the others at low load. |
| Idle close | Objects sleep and stop costing money. | The first query after a close pays for a new connection (`keepWarm` from a cron removes it). |
| One thread per object | No locks inside the object. | CPU-heavy work delays every call on that object. Keep handlers I/O bound. |
| Transactions pinned to one object | The session lives where the calls run. | A transaction's calls cannot spread over the pool. |

## Location

A Durable Object stays where it was first created. Every query travels from the object to your
database, so the distance between them matters more than the distance to the user. Set `location`
(or `POOL_LOCATION`) to the
[location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) closest
to your cluster before the objects are first created. To move existing objects, change `prefix` so
that new objects are created with new names.

## Related

- [Sizing and cost](sizing-and-cost.md)
- [Operations](operations.md)
- [Admission control](admission.md)

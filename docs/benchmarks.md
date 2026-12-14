---
title: "MongoDB on Cloudflare Workers: pool benchmarks"
navTitle: Benchmarks
description: Measured throughput, latency and connection counts for connecting per request, a shared client and the MEP pool host, plus overflow and scale to zero, with steps to reproduce and to benchmark your own Worker.
---

# Benchmarks

On one machine with a local MongoDB 8.2 server, a shared client served 8 to 12 times as many
requests per second as a new `MongoClient` per request, which opened two server connections for
every request. `createPoolHost` reached 81% to 99% of a bare shared client's throughput with at most
10 connections, and in a simulated pool of four objects, objects woke one at a time under load and
every MongoDB connection was closed within 2.7 seconds of the load stopping (`idleMs` of 2,000).

> [!CAUTION]
> **These are not production numbers.** Apart from the [Singapore run](#on-cloudflare-singapore-with-atlas),
> every result on this page comes from one laptop talking to a MongoDB server on the same machine,
> with no network and no TLS. They compare approaches; they
> don't predict the latency or throughput you'll see. A load test from one device and one IP address
> can't reproduce real traffic either: the device runs out of sockets and CPU first, and Cloudflare
> may rate-limit or challenge heavy traffic from a single IP. To measure your own Worker, see
> [Benchmark your own deployment](#benchmark-your-own-deployment) and
> [Limits of these benchmarks](#limits-of-these-benchmarks).

## On Cloudflare Singapore with Atlas

The 3.0.0 release was validated on Cloudflare against MongoDB Atlas, on December 12, 2026:

- one cell of 8 pool objects (`location: apac`), placed in Singapore;
- an Atlas shared-tier cluster in AWS ap-southeast-1;
- load generator Workers in the Singapore colo, 25 req/s each, open loop;
- a read mix of `users.byId` and `teams.byId` (`findOne`), `matches.page` (paged `find`) and
  `leaderboards.top` (top 20);
- 40 s steps, plus a 60 s step at 50 req/s with the pool Worker redeployed during it.

The harness is [`bench/cloudflare`](../bench/cloudflare) (`run.mjs --mode mep --steps 25,50,100
--step-sec 40`). Latency is measured from the generator Worker, so it includes the hop into the pool.

| Offered | Sent | Delivered | Errors | p50 | p95 | p99 | p99.9 |
|---|---|---|---|---|---|---|---|
| 25 req/s | 999 | 25 req/s | 0 | 9 ms | 51 ms | 128 ms | 347 ms |
| 50 req/s | 1,998 | 50 req/s | 0 | 7 ms | 51 ms | 94 ms | 187 ms |
| 50 req/s, pool redeployed mid-step | 2,998 | 50 req/s | 0 | 9 ms | 47 ms | 161 ms | 187 ms |
| 100 req/s | 3,996 | 99.1 req/s | 32 (0.8%), all `MongoEdgeBusyError` | 472 ms | 1,497 ms | 2,200 ms | 3,232 ms |

At 100 req/s the cluster is the limit: that Atlas tier serves about 110 operations a second at any
concurrency, so requests wait their turn and the latency climbs. The 32 errors are refusals that
prove nothing ran (every pool object tried was busy until the wait ran out); none was replayed.

Not established by these runs: a multi-hour soak, throughput with more than one cell, the adaptive
limit under a database throttle, and redeploys that Cloudflare defers past the test window.

## Self-hosted mep-server

`server/` is a Rust runtime (Tokio, Axum, the official MongoDB driver) that serves MongoDB over
HTTP/2 and BSON, with the same admission rule: permits never exceed sockets, and a request that would
queue longer than `MEP_QUEUE_MS` is refused before it runs. These runs used a local 3-node replica
set with 200 ms injected per operation and 450 sockets, so the raw driver tops out near 2,180 ops/s.
Each row is 3 runs. The control is the same server with admission off (`MEP_ADMISSION=0`).

| Offered | With admission: ok within 500 ms | p99 | Admission off: ok within 500 ms | p99 |
|---|---|---|---|---|
| 2,000 req/s | 1,978–1,980/s (100% fulfilled) | 228–270 ms | 1,979/s | 231–237 ms |
| 2,100 req/s | 2,078–2,079/s (100% fulfilled) | about 220 ms | not run | |
| 2,500 req/s | 2,179–2,190/s | 414–416 ms | 255–257/s | 2.77–2.83 s |
| 3,000 req/s | 2,182–2,186/s | 415–417 ms | 98–99/s | 7.28–7.35 s |

Below capacity the two are the same. Above it, the server without admission still completes as many
operations, but almost none inside the deadline; with admission the excess is refused at once and
8.5–22× more requests finish within 500 ms. The server used 0.3–0.4 CPU cores and opened 450 sockets
in total for 518,000 successful calls, closing none. From cold at 1,000 req/s, opening up to 8
connections at a time (`MEP_MAX_CONNECTING`, the default) gave 100% fulfilment with a p99 of about
225 ms; with 2 it was 99.92% and about 656 ms.

These are local numbers: the setup is in [server/README.md](../server/README.md) and the full records
in [docs/design/v3-benchmarks.md](design/v3-benchmarks.md). A real VPS pair has not been tested yet.

## What is measured, and why

MEP (mongo-edge-pool) makes three claims that you can measure:

1. **A warm, shared client is much cheaper than connecting per request.** A Worker that creates a
   `MongoClient` for every request pays for new connections every time. A pool object opens its
   client once and reuses it.
2. **The pool host bounds connections and refuses extra work before it runs.** With
   `edgeClientOptions()`, one object uses at most 8 operation sockets, however many requests arrive.
   Above `maxInFlight`, a request gets a `503` before your handler runs.
3. **Objects wake in order and go back to sleep.** Under load, traffic overflows from `pool-0` to
   `pool-1` and onward. When load stops, every object closes its client after `idleMs`, and the
   database sees its connections drop to zero.

The repository has three benchmark scripts in [`bench/`](../bench):

| Script | Measures | Runs against |
|---|---|---|
| `connect-vs-pool.mjs` | Claims 1 and 2: throughput, latency and connections for three ways to run one query. | A real `mongod` on your machine. |
| `overflow.mjs` | Claim 3: overflow, refusals and idle close for a whole pool. | A real `mongod`, with the pool simulated in one process. |
| `remote.mjs` | Latency and `Server-Timing` of your deployed Worker. | Your Worker on Cloudflare. |

## Environment

The reference results on this page come from one run of each local benchmark. The raw files, with
every parameter, are in [`bench/results/reference/`](../bench/results/reference).

| | |
|---|---|
| Machine | Apple M5, 10 cores, 16 GiB, macOS (Darwin 27.0.0, arm64) |
| Node.js | 24.22.2 |
| MongoDB server | 8.2.6, standalone `mongod`, WiredTiger, started by `mongodb-memory-server` 11.4.0 |
| Connection | `127.0.0.1`, no TLS, no authentication |
| MongoDB driver | `mongodb` 7.10.0 |
| Code | commit `417d4d0`, with other uncommitted work in the tree that does not touch `src/` |
| Date | December 7, 2026 |

The load generator, the driver and the pool run in one Node.js process. `mongod` runs as a separate
process on the same machine. The machine was also running other work during the runs: the load
average was between 3.5 and 9.6 on 10 cores. Expect differences of 10% to 20% between runs.

Two kernel limits shape the results for a new client per request: macOS has 16,384 ephemeral ports
(49152 to 65535), and its listen backlog (`kern.ipc.somaxconn`) is 128.

## Results

### Connect per request, shared client, and pool host

`bench/connect-vs-pool.mjs` runs the same handler in three ways:

- **A: new client per request.** `new MongoClient(uri)`, `connect()`, one query, the response, then
  `close()` after the response, as `ctx.waitUntil(client.close())` would in a Worker. Driver
  defaults.
- **B: one shared client.** One `MongoClient` with driver defaults (`maxPoolSize` 100), reused by
  every request, with no admission control. This is the upper bound for a warm client.
- **C: `createPoolHost`.** The pool host from this library with `edgeClientOptions()`
  (`maxPoolSize` 8) and the default `maxInFlight` of 64, serving real `Request` objects through
  `host.serve()`. This is what one pool object runs.

Each case is a closed loop: `concurrency` clients each send a request, read the whole response, and
send the next one. The query is `findOne` by `_id` on 10,000 seeded documents, or `insertOne` of a
small document into an empty collection. Each case measures for 10 seconds after a 2-second warm-up.
Mode A measures for 3 seconds after 0.5 seconds, because it opens two sockets per request and each
closed socket keeps its port in TIME_WAIT for 30 seconds. A longer run uses up all ephemeral ports.
Each mode A case starts only once fewer than 1,000 sockets are in TIME_WAIT.

A client whose request is refused (`503` with `x-edge-pool-busy`) waits for `Retry-After` (1 second)
before its next request. A client whose request fails waits 10 ms.

**`findOne` by `_id`**

| Mode | Concurrency | Requests/s | p50 ms | p95 ms | p99 ms | Refused | Errors | Connections created | Peak open |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A: new client per request | 1 | 963 | 0.98 | 1.64 | 2.87 | 0 | 0 | 6,596 | 2 |
| B: one shared client | 1 | 8,787 | 0.1 | 0.19 | 0.34 | 0 | 0 | 3 | 3 |
| C: createPoolHost | 1 | 7,818 | 0.11 | 0.22 | 0.38 | 0 | 0 | 3 | 3 |
| A: new client per request | 16 | 1,323 | 11.13 | 18.85 | 23.56 | 0 | 0 | 9,408 | 32 |
| B: one shared client | 16 | 15,895 | 0.87 | 1.89 | 2.7 | 0 | 0 | 18 | 18 |
| C: createPoolHost | 16 | 12,873 | 1.11 | 2.04 | 2.79 | 0 | 0 | 10 | 10 |
| A: new client per request | 64 | 1,673 | 37.86 | 48.34 | 57.27 | 0 | 0 | 12,288 | 128 |
| B: one shared client | 64 | 13,707 | 4.14 | 7.5 | 10.18 | 0 | 0 | 66 | 66 |
| C: createPoolHost | 64 | 12,683 | 4.67 | 7.29 | 9.43 | 0 | 0 | 10 | 10 |
| A: new client per request | 256 | 1,661 | 119.7 | 155.08 | 672.34 | 0 | 310 | 12,969 | 229 |
| B: one shared client | 256 | 12,937 | 19.24 | 26.26 | 30.62 | 0 | 0 | 102 | 102 |
| C: createPoolHost | 256 | 12,437 | 4.82 | 7.14 | 8.48 | 1,923 | 0 | 10 | 10 |

**`insertOne`**

| Mode | Concurrency | Requests/s | p50 ms | p95 ms | p99 ms | Refused | Errors | Connections created | Peak open |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| A: new client per request | 1 | 1,286 | 0.7 | 1.15 | 2.31 | 0 | 0 | 9,270 | 2 |
| B: one shared client | 1 | 11,194 | 0.08 | 0.12 | 0.21 | 0 | 0 | 3 | 3 |
| C: createPoolHost | 1 | 10,457 | 0.09 | 0.12 | 0.22 | 0 | 0 | 3 | 3 |
| A: new client per request | 16 | 1,389 | 10.78 | 18.12 | 22.59 | 0 | 0 | 10,328 | 32 |
| B: one shared client | 16 | 14,516 | 0.91 | 2 | 3.04 | 0 | 0 | 18 | 18 |
| C: createPoolHost | 16 | 12,862 | 1.06 | 2.15 | 3.06 | 0 | 0 | 10 | 10 |
| A: new client per request | 64 | 1,470 | 40.83 | 59.35 | 97.92 | 0 | 0 | 10,306 | 128 |
| B: one shared client | 64 | 16,542 | 3.54 | 5.85 | 8.08 | 0 | 0 | 66 | 66 |
| C: createPoolHost | 64 | 14,121 | 4.15 | 6.71 | 8.39 | 0 | 0 | 10 | 10 |
| A: new client per request | 256 | 1,686 | 115.37 | 151.61 | 630.94 | 0 | 354 | 12,572 | 480 |
| B: one shared client | 256 | 15,068 | 16.45 | 22.16 | 26.03 | 0 | 0 | 102 | 102 |
| C: createPoolHost | 256 | 14,967 | 4.02 | 6.03 | 7.96 | 1,927 | 0 | 10 | 10 |

- **Requests/s** counts successful responses only.
- **Refused** counts `503` refusals from the pool host. A refused request never reached MongoDB, and
  the median refusal took 0.01 ms.
- **Connections created** is the change in `serverStatus().connections.totalCreated` over the whole
  case, warm-up included.
- **Peak open** is the most connections open at once, above the idle baseline, sampled every 100 ms.

### Overflow and scale to zero

`bench/overflow.mjs` runs a pool of four objects in one process. Each object has its own
`createPoolHost` and its own `MongoClient` to the same `mongod`, as separate Durable Objects would.
`createPool(...).fetch()` routes every request, so the overflow router is the real one. The settings
come from `readPoolConfig`:

| Setting | Value |
|---|---|
| `POOL_SIZE` | 4 |
| `POOL_MAX_INFLIGHT` | 8 per object |
| `POOL_OVERFLOW_ATTEMPTS` | 2 (default) |
| `POOL_BUSY_RATIO` | 0.85 (default), so an object at 7 of 8 counts as busy |
| `POOL_IDLE_MS` | 2,000 |
| `maxPoolSize` | 4 per object |

Each request runs one `findOne` and then waits 25 ms, which stands in for the round trip to a remote
cluster and keeps each slot busy long enough for objects to fill up. The load is a closed loop of
clients that grows in 5-second steps, drops to 4 clients, then stops. A client that gets a final
`503` waits 1 second.

| Clients | OK requests/s | Objects awake (max) | Awake at step end | Overflow % | 503 % | p50 ms | p95 ms | Open connections (max) | Served by |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| 1 | 37 | 1 | 1 | 0 | 0 | 27.2 | 28.66 | 2 | pool-0 100% |
| 4 | 145 | 1 | 1 | 0 | 0 | 27.67 | 29.23 | 5 | pool-0 100% |
| 8 | 286 | 2 | 2 | 0 | 0 | 27.76 | 30.18 | 9 | pool-0 79%, pool-1 21% |
| 16 | 582 | 3 | 3 | 10.4 | 0 | 27.4 | 30.12 | 16 | pool-0 43%, pool-1 42%, pool-2 14% |
| 32 | 892 | 4 | 4 | 13.2 | 0.9 | 27.32 | 29.62 | 22 | pool-0 29%, pool-1 30%, pool-2 27%, pool-3 15% |
| 48 | 983 | 4 | 4 | 14.7 | 2.1 | 27.4 | 29.61 | 23 | pool-0 26%, pool-1 27%, pool-2 26%, pool-3 20% |
| 4 | 147 | 4 | 1 | 0 | 0 | 26.95 | 28.14 | 24 | pool-0 100%, pool-2 0% |

When each object opened and closed its `MongoClient`, in seconds since the first step:

| Object | Event | At (s) | Clients at the time |
|---|---|---:|---:|
| pool-0 | opened | 0.02 | 1 |
| pool-1 | opened | 10.04 | 8 |
| pool-2 | opened | 15.03 | 16 |
| pool-3 | opened | 20.03 | 32 |
| pool-2 | closed | 32.18 | 4 |
| pool-3 | closed | 32.28 | 4 |
| pool-1 | closed | 32.35 | 4 |
| pool-0 | closed | 37.23 | stopped |

The load stopped at 35.0 seconds. After that:

| Seconds after stop | Objects awake | Which | Open connections |
|---:|---:|---|---:|
| 0.1 | 1 | pool-0 | 6 |
| 1.2 | 1 | pool-0 | 6 |
| 2.2 | 1 | pool-0 | 6 |
| 2.7 | 0 | (none) | 0 |
| 5.8 | 0 | (none) | 0 |

**Overflow %** is the share of responses that carried `overflow` in `Server-Timing`: a busy object
refused the request and the next object ran it. **503 %** is the share where every object tried was
full. **Open connections** counts every connection from the pool objects to `mongod`, monitoring
connections included.

## Under load in workerd

These runs use Cloudflare's own runtime: `npm run test:workers` starts the end-to-end app under
`wrangler dev` 4.171.1 (workerd, real Durable Objects and RPC) against a one-member MongoDB replica
set from `mongodb-memory-server`, all on the same laptop as above, on December 8, 2026. Each wave
sends 8 Worker invocations at once, each running 100 calls at once (1 `insertOne` to 3 `find` with a
`limit`), so 800 calls arrive together at a pool of 3 objects that each run 64 at a time.

> [!CAUTION]
> The latencies below are queueing on one laptop under a burst of 800 simultaneous calls, with the
> load generator, workerd and `mongod` sharing its cores. Compare them with each other; do not
> quote them as Cloudflare or Atlas latencies.

### Waiting when every object is full

| Version | Calls | Served | Refused (`MongoEdgeBusyError`) | Other errors |
|---|---|---|---|---|
| Before waiting (refuse when every object tried is full) | 8,000 | 2,173 (27%) | 5,827 | 0 |
| With waiting (default), 6 runs | 91,200 | 91,200 (100%) | 0 | 0 |

Both versions lost nothing: every refused call had not run, and every acknowledged insert was stored
exactly once. Before, a burst larger than the pool's in-flight limits was mostly refused; with
waiting, calls queue in the objects in round robin, each until its deadline, and the burst is
served. The queue is bounded, so a burst far beyond it is still refused cleanly.

### Pool coordination under load

**2.1: coordinated by `pool-0`.** The same load, in two classes that differ only in the
`coordinator` option: on (the default, `pool-0` hosts the pool table) and off (no shared table).
Modes were interleaved wave by wave, after one warm-up wave each. Each run measured 5 waves per mode
(4,000 calls per mode). Every call was served in every run, with no refusals and no errors. Run on
December 8, 2026.

| Run | Coordinated by `pool-0` p50 / p95 / p99 | None p50 / p95 / p99 |
|---|---|---|
| 1 | 158 / 584 / 659 ms | 141 / 566 / 643 ms |
| 2 | 162 / 571 / 654 ms | 162 / 576 / 676 ms |
| 3 | 191 / 628 / 765 ms | 169 / 642 / 806 ms |
| 4 | 161 / 602 / 712 ms | 186 / 627 / 714 ms |

Neither mode is consistently faster: each wins some percentiles in some runs, and a mode's p50
moves by up to 33 ms between its own runs, more than between modes. That is expected: a heartbeat is
sent after a reply is built and is never awaited by a call, and on `pool-0` it is in-memory work.

**2.0: a separate coordinator object vs a MongoDB collection.** Before 2.1 the table lived in a
separate coordinator object, and a MongoDB collection (the "board", one row per object) was the
alternative. Same load and method; runs 1–4 used the first version of the coordinator, runs 5–6 the
released 2.0 one. Each run measured 7 waves (5,600 calls per mode), except run 3 (3 waves, 2,400
calls). Every call was served in every run.

| Run | Coordinator p50 / p95 / p99 | MongoDB board p50 / p95 / p99 | None p50 / p95 / p99 |
|---|---|---|---|
| 1 (first version) | 165 / 655 / 870 ms | 186 / 655 / 784 ms | 179 / 620 / 737 ms |
| 2 (first version) | 163 / 628 / 727 ms | 154 / 617 / 711 ms | 162 / 613 / 716 ms |
| 3 (first version) | 184 / 661 / 777 ms | 141 / 558 / 670 ms | 125 / 537 / 613 ms |
| 4 (first version) | 163 / 640 / 833 ms | 174 / 612 / 711 ms | 149 / 570 / 668 ms |
| 5 (2.0) | 141 / 537 / 631 ms | 150 / 584 / 675 ms | 145 / 574 / 674 ms |
| 6 (2.0) | 153 / 583 / 684 ms | 135 / 574 / 664 ms | 138 / 554 / 642 ms |

In the first version, a load relayed by the coordinator could mark another object busy, and the
coordinator mode had the highest p95 and p99 in all four runs, 2% to 27% above no shared table: a
relayed load is up to a few seconds old, and calls kept away from objects that had already drained.
Since 2.0, relayed loads only steer the ramp and the round-robin weights, and only an object's own
reply marks it busy; 2.1 keeps that rule.

**The difference is where the cost lands.** By construction (it is not measured here), the MongoDB
board sent every active pool object's two commands per second to your cluster. A heartbeat is one
Durable Object request per active object per second and nothing on your cluster; in 2.1 it goes to
`pool-0`, which is awake anyway whenever the pool is busy. That is why 2.1 keeps the table in
`pool-0` and removed the board.

**What these runs do not show.** The pool table matters when isolates differ in what they have
seen, for example a new isolate that has only talked to `pool-0`. One laptop with 8 invocations
does not reproduce thousands of isolates across locations, and on Cloudflare the objects run on
separate machines. The router tests check that behavior exactly instead (see
[Algorithms](algorithms.md#how-it-is-tested)); measure your own deployment with `bench/remote.mjs`.

## What the numbers mean

**Connecting per request is expensive even in the best case.** Every request in mode A created two
server connections: the driver's monitoring connection and one for the operation. A shared client
created none after it started. A shared client served 8 to 12 times as many requests per second,
and the pool host 7.5 to 9.7 times as many. This is a lower bound. Here the server is on
`127.0.0.1`, with no TLS, no authentication and no network between them, so a new connection costs
well under a millisecond. From a Worker to MongoDB Atlas, each new connection needs a TCP handshake,
a TLS handshake, SCRAM authentication and server discovery across the replica set, all over the
internet. That is several round trips, typically tens to hundreds of milliseconds, paid on every
request.

**Connecting per request fails under bursts.** At 256 concurrent clients, mode A received 310 and 354
`ECONNRESET` errors: new connections arrived faster than the server accepted them, and the kernel's
listen backlog of 128 overflowed. A first attempt at a 10-second mode A run also exhausted the
machine's 16,384 ephemeral ports (`EADDRNOTAVAIL`), because every closed socket holds its port for
30 seconds. On Cloudflare you do not manage ports, but your cluster still sees every one of those
connections: Atlas limits connections per tier, and each new one costs the server CPU for TLS and
authentication.

**The pool host costs little over a bare client.** At concurrency 1, the host added about 0.01 ms
per request at the median (0.11 ms against 0.10 ms for `findOne`). That covers admission, the idle
tracker, and the copies of the `Response` that add `Server-Timing` and the load header. Across all
cases it reached 81% to 99% of the shared client's throughput.

**The pool host bounds connections.** It never used more than 10 connections: 8 for operations from
`edgeClientOptions()` and 2 for monitoring. The shared client with driver defaults grew to 102. Your
cluster sees `objects × (maxPoolSize + monitoring)`, however many requests arrive. See
[Sizing and cost](sizing-and-cost.md).

**Refusals are cheap, and they are the point.** At concurrency 256, the host ran 64 requests at a
time and refused the rest in about 0.01 ms, before any database work. Its latency stayed close to
the 64-client case (p99 8.48 ms against 30.62 ms for the shared client). Do not read this as the
pool host being faster at 256: the refused clients waited a second each, so fewer requests competed
at once. In a deployed pool, the Worker sends a refused request to the next object instead, which
the overflow benchmark shows.

**Objects wake in order and close when idle.** With one to four clients, `pool-0` served
everything and no other object opened a connection. `pool-1` woke when 8 clients filled `pool-0` to
its busy ratio, and each later step woke one more object. When the load dropped to 4 clients,
`pool-1`, `pool-2` and `pool-3` closed their clients 2.2 to 2.3 seconds later while `pool-0` kept
serving. When the load stopped, `pool-0` closed after 2.2 seconds, and by 2.7 seconds `mongod` had no
connections from the pool left. On Cloudflare, that is the point at which an object can hibernate
and stop being billed for duration.

**Overflow has a cost.** At 16 or more clients, 10% to 15% of responses were retried on a second
object. Each retry is one more Durable Object request. With 48 clients against 32 slots, 2.1% of
requests were refused by both objects they tried. In production, raise `POOL_MAX_INFLIGHT` or
`POOL_SIZE` if you see a steady overflow rate. See [Operations](operations.md).

### Limits of these benchmarks

- **This is not Cloudflare.** The overflow benchmark runs every object in one Node.js process, with
  one overflow router. On Cloudflare, each object is a separate Durable Object, every hop from the
  Worker to an object crosses the network, and many Worker isolates each keep their own busy hints.
  The order in which objects wake and the idle close are the same code; the timings are not.
- **The network is missing.** Every number here leaves out the round trip from the client to
  Cloudflare and from the object to your cluster. Those usually dominate. Measure them with
  `bench/remote.mjs`.
- **One machine.** The load generator, the pool and `mongod` share 10 cores, and other work ran at
  the same time. A closed loop at high concurrency is limited by this machine, not by MongoDB.
- **Standalone server.** A replica set adds monitoring connections per member and a different write
  path.

## How to reproduce

You need Node.js 20 or later. The local benchmarks download a MongoDB binary the first time they
run, as the integration tests do.

```sh
git clone https://github.com/Amon20044/mongo-edge-pool.git
cd mongo-edge-pool
npm ci
```

Run both local benchmarks with short durations (about 6 minutes, most of it waiting for closed
sockets to leave TIME_WAIT between mode A cases):

```sh
npm run bench
```

Run each one with the settings used on this page:

```sh
node bench/connect-vs-pool.mjs     # 10 s per case (3 s for mode A), 24 cases, about 9 minutes
node bench/overflow.mjs            # 7 load steps of 5 s, then 6 s of idle
```

Each script prints its tables and writes a JSON file to `bench/results/`, with the machine, the
software versions, the git commit and every parameter. Pass `--help` to see the flags, for example
`--concurrency 1,64`, `--ops find`, `--modes B,C`, `--max-inflight 32` or `--latency-ms 50`. To print
Markdown tables from result files, run `node bench/summary.mjs <file>...`.

The [Benchmarks workflow](../.github/workflows/bench.yml) runs both local benchmarks every week and
on demand, and attaches the JSON files to the run. GitHub-hosted runners are shared machines, so use
those runs to spot trends between commits, not as absolute numbers.

## Benchmark your own deployment

The local numbers cannot tell you how your Worker performs, because the distance between your pool
objects and your cluster decides most of the latency. `bench/remote.mjs` measures a deployed Worker.
It has no dependencies, so you can copy it to any machine with Node.js 20 or later.

1. Deploy a Worker that routes through `createPool().fetch()`. The
   [example Worker](../examples/worker-mongodb) works: `GET /items` reads, `POST /items` writes.
2. Pick a route that does what your real traffic does. A route that only returns a constant measures
   the Worker and the Durable Object, not MongoDB.
3. Start with a low rate to see the latency of a warm pool:

   ```sh
   node bench/remote.mjs https://my-api.example.workers.dev/items --rps 10 --duration 30 --warmup 5
   ```

4. Raise the rate in steps, for example 50, 100, then 200 requests per second, and run each step for
   at least 30 seconds:

   ```sh
   node bench/remote.mjs https://my-api.example.workers.dev/items --rps 100 --duration 60 --concurrency 256
   ```

5. To measure writes, pass a method, headers and a body:

   ```sh
   node bench/remote.mjs https://my-api.example.workers.dev/items --method POST \
     -H 'content-type: application/json' --body '{"name":"bench"}' --rps 20 --duration 30
   ```

6. To measure a cold start, wait longer than `POOL_IDLE_MS` with no traffic, then run a short test
   at a low rate. The first requests pay for a new connection.

The script starts requests on a fixed schedule. A slow response does not slow the schedule, so the
offered rate stays what you asked for, and latency counts from the moment each request was due.
`--concurrency` caps requests in flight. A request that would exceed the cap is not sent and is
reported as skipped. If you see skipped requests, raise `--concurrency` or run from a bigger machine:
the client is the bottleneck, not your Worker.

Run it from a machine near your users, or from several places, because the Worker runs in the
Cloudflare location closest to the client. Load from a home connection is often limited by that
connection, not by Cloudflare.

### Read the report

| Line | What it tells you |
|---|---|
| `latency ms` | Time from the scheduled start to the last byte, for successful responses. It includes the network between your machine and Cloudflare. |
| `status codes` | A `503` here means every object the request tried was full. See [Operations](operations.md). |
| `served by` | Which pool objects answered, from `edge;desc="pool-N"`. At low rates, `pool-0` should answer almost everything. |
| `overflow` | The share of responses that a busy object refused before another object ran them. A steady rate above a few percent means `POOL_MAX_INFLIGHT` or `POOL_SIZE` is too small. |
| `edge;dur` | Time inside the Worker, including every attempt. |
| `object;dur` | Time inside the pool object: your handler and its MongoDB round trips. Compare it with `latency ms` to see how much is network to Cloudflare. |
| `queue;dur` | Responses that waited for an idle close to finish. Entries of 0.1 ms are scheduling noise, not a close. |
| `object colo` | Where your pool objects run. It should be the location nearest your cluster. If it is not, see `POOL_LOCATION` in [Sizing and cost](sizing-and-cost.md) and [Operations](operations.md). |
| `worker colo` | Where your Worker ran, from the `cf-ray` header. It is usually near the machine running the test. |

The JSON file has the same numbers. It leaves out the query string of the URL, which can carry
tokens, and the values of the headers you passed.

To check the sizing math in [Sizing and cost](sizing-and-cost.md), note the rate at which a second
object first appears in `served by`. Until then `pool-0` serves almost everything, so that rate is
roughly what one object handles at your `POOL_MAX_INFLIGHT`. A single test machine reaches the
Worker through one or a few Worker isolates; real traffic spreads over many, and each isolate learns
busy objects on its own, so expect a little more overflow in production at the same rate.

## Related

- [Sizing and cost](sizing-and-cost.md)
- [Operations](operations.md)
- [Architecture](architecture.md)

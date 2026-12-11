---
title: "Load balancing and admission algorithms for MongoDB pools"
navTitle: Algorithms
description: Every algorithm MEP uses to route, admit, batch and budget MongoDB work on Cloudflare Workers, where it runs, and its time and memory cost.
---

# Algorithms

MEP decides where each query runs, whether it runs now, waits, or goes elsewhere, and how much of
your cluster it may use. Each decision is a small, well-known algorithm. This page lists them all,
where each one runs, and what it costs.

The hot path stays effectively O(1): per query, the Worker does O(pool size) work (at most 64) and
the Durable Object O(lanes) work (4 by default). No query waits on a central service: the
pool table in `pool-0` is updated beside the queries, about once per second per active object.

Symbols: **N** pool size, **A** overflow attempts, **L** lanes, **W** waiting requests, **n** latency
samples per window, **B** histogram buckets, **K** executors, **E** objects holding a lease,
**Q** distinct reads in flight, **b** items in one batch, **k** length of a query key.

## Routing between pool objects

The Worker orders the pool objects for every call, from the load each object reported on its last
reply and the load `pool-0` reported for the others. Four regimes, each O(N):

| Regime | When | Order |
|---|---|---|
| Fill first | `pool-0` is under `rampRatio` (0.6) of its in-flight limit | `pool-0`, then the rest by index: one warm connection serves everything, idle objects sleep. |
| Ramp | `pool-0` is between `rampRatio` and `busyRatio` (0.85) | A share of calls proportional to how far it is into that band goes to the next object first: 0% at 0.6, 50% at 0.725, 100% at 0.85. A credit counter spreads them evenly (never two in a row at 50%), not at random. |
| Saturation | Every object reported 0.6 or more in the last 5 s | Smooth weighted round robin (as in nginx) over the free objects, weighted by free capacity `round((1 − load) × 100)`: exact proportions, and the most loaded object never gets two calls in a row. |
| Full | Every object is busy | The order rotates by one per call, and calls are sent marked `wait`, so they queue in the objects in round robin until their deadline. |

A call first tries objects without waiting: a full object refuses at once (nothing ran) and the call
moves on, within the retry budget. Only when every object tried is full does it wait, at most
`maxAttempts` times. Waiting is bounded twice: by the object's queue (`waitQueue` × in-flight
limit) and by the call's deadline.

## In the Worker

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Fill, ramp, weighted round robin, rotation | Which object a call tries first (see above). | O(N) | O(N) per isolate |
| Peer load adoption | Loads relayed from `pool-0` replace this isolate's own view of an object only when they are newer. They steer the ramp and the round robin weights, but never set a busy hint: a relayed load is up to a few seconds old, and the object may have drained since. Only an object's own reply marks it busy. | O(P), P peers | O(N) |
| Placement by measurement | With `location: 'auto'`, one isolate wins a claim in a registry object, probes the 9 location hints in parallel (connect time, best of 3 pings), stores the fastest; every other isolate waits for that answer. | O(regions) once per deployment | O(regions) |
| Soft-state busy hints with a TTL | Skip an object for `POOL_BUSY_HINT_MS` after it reports load ≥ `busyRatio` or a queue delay above target. No shared state. | O(1) per reply | O(N) |
| Proactive warm-up | At 60% load, wake the next object in the background (`waitUntil`) so overflow lands on an open connection. Once per 10 s per object. | O(1) | O(N) |
| Retry budget | Overflow retries and hedges may add at most 10% load, plus a small per-second floor. Stops retry storms when every object is full. | O(1) | O(1) |
| Deadline propagation | The query's remaining time travels with it; objects refuse work that cannot start in time. | O(1) | O(1) |
| Hedged reads | If a read has no answer after the recent p95 latency, send it to another object too; first answer wins. Within a 5% budget. | O(B) for the p95 | O(B) |
| Streaming latency histogram | Log-spaced buckets (≤ 5% relative error) with exponential decay, for the p95 above. | O(1) record, O(B) quantile | O(B), B ≈ 300 |

## In the Durable Object

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Atomic try-acquire | Admit the request or refuse with "busy" before anything runs. The check and the reservation are one synchronous step. | O(1) | O(1) |
| Bounded wait queue | A call marked `wait` is admitted up to `waitQueue` × the in-flight limit more, skips the CoDel refusal, and waits in its lane until its deadline. | O(1) admit, O(L) start | O(W) |
| At-most-once writes | With an idempotency key, the key and the encoded result are written in the same transaction as the write; a concurrent duplicate either sees the key or loses on its `_id` and returns the stored result. | one transaction | one document per key, TTL-expired |
| Cursor and transaction leases | A streamed cursor or an open transaction holds a work reference (so the idle close waits) and an idle timer; each call re-arms it; expiry closes or aborts. | O(1) | O(open cursors + transactions) |
| Heartbeat pacing | At most one heartbeat per `beatMs`, only when a reply is built (so only with traffic), never awaited; failures back off 1, 2, 4 … 30 s. | O(1) | O(1) |
| Single-flight connection | Open one `MongoClient` per cluster, even when many requests arrive cold. | O(1) | O(1) |
| Reference count + debounced idle timer | Close the client after `POOL_IDLE_MS` of no work (±20% jitter) so the object can hibernate. | O(1) | O(1) |
| Query consolidation | Identical reads in flight share one execution (like Vitess's consolidator). Nothing is cached after it settles. | O(k) | O(Q) |
| Micro-batching | `findOne({ _id })` calls in a short window become one `$in` query; `insertOne` calls become one unordered `insertMany`. | O(1) add, O(b) flush | O(b) |
| Priority admission | Lanes with strict priority for admin, deficit round robin by weight for the rest, reserved slots (never the last one), and aging so no lane starves. | O(L) per operation | O(L + W) |
| CoDel-style queue control | If even the shortest wait in a 100 ms interval exceeded the target, a standing queue exists: refuse new arrivals at once so the Worker overflows them. | O(1) | O(1) |
| AIMD adaptive limit | Grow the concurrency limit by 1 while latency is healthy; multiply by 0.7 on overload (p90 above 2 × the best recent latency + 5 ms, or an overload error), then hold for 5 s. p90 by quickselect, not sorting. Fullness is measured against what the lane may use, so the admin reserve does not hide a full limit. | amortized O(1); O(n) per window | O(n) |
| Elastic connections | With `POOL_MAX_CONNECTIONS`: while calls wait and latency is healthy, grow straight to the measured demand (in flight + waiting), capped at the object's fair share of the leasable budget, then × 1.5 per window; under half used, shrink × 0.75, never below the starting share or 1.5 × what was used. The limit it would take is what the object asks `pool-0` for. A connection refusal (`isConnectionError`) is not a latency sample: it holds the object at its open sockets for 15 s (`Gate.holdAt`). | O(1) | O(1) |
| Queue time | A call waits for admission at most `min(budgetMs, maxQueueMs)` (the client's `queueMs`); past it the object refuses and nothing ran. The host wait queue is a FIFO with lazy deletion: O(1) amortized per grant and per timeout. | O(1) | O(waiters) |
| Socket count from driver events | `connectionCreated` and `connectionClosed` (CMAP) update a count per node; the heartbeat reports the busiest node, since Atlas limits connections per node. | O(1) per event, O(nodes) per heartbeat | O(nodes) |
| Token buckets with borrowing | Operations-per-second budget shared by lanes; idle lanes' tokens go to a spare pool. | O(L) | O(L) |

## In `pool-0` (pool coordination)

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Pool table | One row per active object (load, location, lease), in memory; a heartbeat updates its row and reads the others still fresh (5 s). | O(P) per heartbeat | O(P) |
| Lease grant on heartbeat | With a budget, a heartbeat renews the object's lease (same epoch) or grants a new one; leases are stored on grant and release, not on renewal. A drop of less than 20% is not a new lease while the pool is not contended, so a steady pool writes nothing. | O(log E) | O(E) |
| Max-min fair share | When the objects want more than the budget, water-filling: the smallest wants are met in full, the rest split what is left equally. | O(P log P) | O(P) |
| Connection accounting | Each other awake object costs max(lease, sockets it reported open, starting share); each object of `POOL_SIZE` that is asleep costs its starting share, because it may wake and open that much before its first lease. A grant comes only from what is left and is at least a starting share when that fits, so by induction the connections open on a node never exceed the budget. | O(P) | O(P) |
| Fail safe | A pool object that cannot reach `pool-0` keeps serving on its last lease and peers, and backs off; queries never wait for it. In connections, when its lease would have expired it drops to its starting share, which `pool-0` keeps free for objects it no longer hears from. A restarted `pool-0` counts every stored lease for one more TTL. | O(1) | O(1) |

## Cells (POOL_CELLS)

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Cell numbering | Object `index` lives in cell `⌊index ÷ POOL_SIZE⌋` at slot `index mod POOL_SIZE`. Cell 0 keeps the names objects had before cells, so an upgrade keeps their state. | O(1) | O(1) |
| Fill first across cells | The Worker routes over every object of every cell with the same overflow router, so cell 1 gets traffic only when the objects of cell 0 are busy; a quiet app wakes one object. | O(cells × POOL_SIZE) per request, at most 4,096 | O(cells × POOL_SIZE) |
| Budget split | Each cell's object 0 runs the pool table for its cell with `⌊POOL_MAX_CONNECTIONS ÷ POOL_CELLS⌋`; inside a cell the connection accounting above applies, so the cells together never exceed the budget. Pool objects refuse a Worker whose cell count differs from theirs. | O(1) | O(1) |

## Global budget and lower-level coordination

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Connection budget solver | `maxPoolSize = ⌊budget ÷ (copies × objects)⌋ − 2 × members`, counting deploy overlap and monitoring sockets. | O(1) | O(1) |
| Distributed semaphore with renewable leases | A coordinator grants permit blocks with a TTL and an epoch (fencing token); the sum never exceeds the budget. | O(log E) amortized per grant or renewal | O(E) |
| Lazy-deletion min-heap | Expires leases in order; a renewal pushes a new entry and stale ones are skipped, with compaction when stale entries outnumber live ones. | O(log E) | O(E) |
| Rendezvous hashing | A key always goes to the same healthy executor; when one fails, only its keys move. | O(K) | O(K) |
| Power of two choices | Unkeyed work goes to the less loaded of two random healthy executors. Max load O(log log K) above average. | expected O(1) | O(K) |
| Circuit breaker | Closed → open → half-open per executor, one trial at a time. | O(1) | O(1) |

## How it is tested

Each algorithm is tested like a contest problem: randomized inputs from a fixed seed (replay any
failure with `SEED=<n> npm test`), checked against a brute-force oracle, plus the edge cases a
problem setter would try.

| Algorithm | Oracle or invariant |
|---|---|
| Quickselect | Equals sorting for every k, on random, all-equal, sorted, reverse-sorted and duplicate-heavy arrays; 200,000 sorted elements in linear time. |
| Min-heap, FIFO | Match a sorted array and a plain array over thousands of random operations, across compactions. |
| Lease table | Agrees with the previous O(E) implementation on 200 random sequences of grants, renewals, releases, stale epochs and expiries; sum ≤ budget after every step. |
| Histogram | Every quantile within the 5% bound of the exact value, on uniform, exponential, bimodal and heavy-tailed data. |
| Semaphore | Random weighted workloads never exceed the permits, and grants follow arrival order. |
| Priority admission | Never above the limit; lower lanes never use the admin reserve; a saturated limit is shared 6 : 3 : 1 by weight. |
| Retry budget | Retries ≤ ratio × requests + floor × seconds, on random schedules. |
| Connection budget | Equals a brute-force search over every maxPoolSize, for 2,000 random inputs. |
| Rendezvous hashing | Within 10% of uniform over 20,000 keys; a failed executor moves only its own keys. |
| Admission race | 20 simultaneous requests against a limit of 3 admit exactly 3. |
| Ramp | Exactly 0, 500 and 800 of 1,000 calls spill at loads 0.6, 0.725 and 0.8; never two spills in a row at 50%. |
| Weighted round robin | Loads 0.6, 0.7, 0.8 give exactly 400 : 300 : 200 of 900 calls; the most loaded object never twice in a row. |
| Router fuzz | 200 random pools × 100 random steps (loads, refusals, peers, merges, time): `order()` is always a permutation of every object. |
| Pool budget in `pool-0` | 2,000 random heartbeats, renewals and leaves over 10 objects: granted ≤ budget after every step; a restart restores leases without double grants. |
| Elastic connections | 8 seeds × 6,000 random wakes, heartbeats, demand changes, drains and sleeps over 6 objects, with sockets that open up to the lease and close only when idle: the connections open on a node stay ≤ `POOL_MAX_CONNECTIONS` after every step, and every object ends within 25% of its fair share. Removing the sleepers' reserve or the count of draining sockets makes it fail. Against a real server, the count the object reports from driver events is within 1 of the server's own (`$currentOp`), and the server never sees more than the budget. |
| Waiting under load | Real MongoDB in workerd: 8 parallel invocations × 100 calls on 3 objects, repeated: every call served, none refused, every acknowledged write stored exactly once. |
| Transactions | 20–30 concurrent read-modify-write transactions on one document against a real replica set: no lost update. |
| Idempotency | 20 simultaneous sends with one key against a real replica set: one write, one result. |

## Related

- [Architecture](architecture.md)
- [Admission control](admission.md)
- [Database client](database-client.md)

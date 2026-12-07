---
navTitle: Algorithms
description: Every algorithm MEP uses to route, admit, batch and budget MongoDB work on Cloudflare Workers, where it runs, and its time and memory cost.
---

# Algorithms

MEP decides where each query runs, whether it runs now, waits, or goes elsewhere, and how much of
your cluster it may use. Each decision is a small, well-known algorithm. This page lists them all,
where each one runs, and what it costs.

The hot path stays effectively O(1): per query, the Worker does O(pool size) work (at most 64) and
the Durable Object O(lanes) work (4 by default). No query waits on a central service; the optional
global budget is renewed about once per lease, not once per query.

Symbols: **N** pool size, **A** overflow attempts, **L** lanes, **W** waiting requests, **n** latency
samples per window, **B** histogram buckets, **K** executors, **E** objects holding a lease,
**Q** distinct reads in flight, **b** items in one batch, **k** length of a query key.

## In the Worker

| Algorithm | What it decides | Time | Memory |
|---|---|---|---|
| Progressive overflow | Fill `pool-0` first; send to the next object only while earlier ones are busy, so idle objects sleep. | O(N + x log x), x busy objects | O(N) per isolate |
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
| Single-flight connection | Open one `MongoClient` per cluster, even when many requests arrive cold. | O(1) | O(1) |
| Reference count + debounced idle timer | Close the client after `POOL_IDLE_MS` of no work (±20% jitter) so the object can hibernate. | O(1) | O(1) |
| Query consolidation | Identical reads in flight share one execution (like Vitess's consolidator). Nothing is cached after it settles. | O(k) | O(Q) |
| Micro-batching | `findOne({ _id })` calls in a short window become one `$in` query; `insertOne` calls become one unordered `insertMany`. | O(1) add, O(b) flush | O(b) |
| Priority admission | Lanes with strict priority for admin, deficit round robin by weight for the rest, reserved slots (never the last one), and aging so no lane starves. | O(L) per operation | O(L + W) |
| CoDel-style queue control | If even the shortest wait in a 100 ms interval exceeded the target, a standing queue exists: refuse new arrivals at once so the Worker overflows them. | O(1) | O(1) |
| AIMD adaptive limit | Grow the concurrency limit by 1 while latency is healthy; multiply by 0.7 on overload. p90 by quickselect, not sorting. | amortized O(1); O(n) per window | O(n) |
| Token buckets with borrowing | Operations-per-second budget shared by lanes; idle lanes' tokens go to a spare pool. | O(L) | O(L) |

## Global coordination (optional)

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

## Related

- [Architecture](architecture.md)
- [Admission control](admission.md)
- [Database client](database-client.md)

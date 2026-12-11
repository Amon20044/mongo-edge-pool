# Scale-out design: from one pool to many cells

Status: **draft for review**. Phase 1 (static cells) is implemented on `feat/cells`. Every later
phase waits for this document to be approved. Nothing here is a performance claim.

## Objective

Reach the **highest sustainable throughput at the lowest cost**, with predictable tail latency,
bounded memory, and strict connection-budget safety, from zero traffic to saturation.

The aim is **not** a maximum count of Durable Objects. MEP should become an adaptive, topology-aware
connection orchestration layer for MongoDB on Cloudflare. It should be judged on how efficiently it
takes traffic from idle to saturation.

### Claims policy

Every number MEP publishes says which of these three kinds it is:

| Kind | Meaning | Example |
|---|---|---|
| **Simulated capacity** | A model's output. Never called "supported". | Site simulator, the capacity formula below. |
| **Measured routing throughput** | Requests through Worker → object with a fake database. | Phase 6 gate R. |
| **Measured end-to-end throughput** | Real MongoDB, within a stated p95/p99 objective. | Phase 6 gate E. |

"1,000 requests a second per object" is Cloudflare's soft guidance and depends on the workload. It
is an input to the model, not a measurement. "4,096 objects" is how many objects can be addressed,
not how many requests are served.

## Capacity model

The database bounds throughput, not the object count. By Little's law, connection-limited
throughput is:

```
RPS ≈ (usable connections × target utilization) ÷ (occupancy per operation × operations per request)
```

Here "usable connections" means the budget minus monitoring sockets and reserves, and "occupancy"
means the mean time an operation holds a socket. Example: 9,650 usable connections × 0.95 ÷ (13 ms ×
1) ≈ 705k RPS. One million RPS needs about 13,700 connections under those assumptions.

The planner reports the binding constraint among:
- connections (the formula above);
- database operations a second (measured, per cluster);
- objects × per-object throughput (measured, not the 1,000 guidance);
- CPU time per request;
- memory per object;
- the latency objective.

Adding objects cannot get past a saturated database. When the database is the binding constraint,
the autoscaler must **stop adding objects** (more objects add contention and monitoring sockets).

## Architecture

```
Data plane (per request)            Control plane (background, never awaited by a request)
  Worker isolate                       Cell coordinator (cell object 0)
   ├─ cell choice  (local state)        ├─ leases to its objects (2.2 algorithm)
   ├─ object order (local state)        └─ reports cell summary upward (adaptive)
   └─ RPC → pool object ──► MongoDB    Budget root (cell 0 object 0, or a dedicated object)
        (gate, queue, driver pool)      ├─ leases to cells, ledger in SQLite
                                        ├─ autoscaler (desired active cells)
                                        └─ reconciliation
```

- **Separation:** a request never waits on a coordinator. Coordinators learn through background
  reports, and Workers learn topology from fields piggybacked on normal replies.
- **Fail-safe direction:**
  - Without contact, an object shrinks to its wake share and a cell shrinks to its floor.
  - Nothing grows without a fresh lease.
  - Contact loss costs throughput, never safety.
- **Single cell:** behaves as 2.2, with the same names and no budget root. That stays the default.

## Invariants

| ID | Invariant | Holds during |
|---|---|---|
| **I1** | Physical sockets from the app to any one MongoDB server (operation plus monitoring) ≤ that server's budget. | Steady state, crashes, partitions, restarts, deploys, budget moves. |
| **I2** | Σ over cells of max(cell lease, cell held, cell floor) ≤ allocatable budget. Inside a cell, the 2.2 rule holds with the cell lease as its budget. | Always. |
| **I3** | A budget unit is never re-granted until its previous holder **acknowledged release** or the **conservative reclamation deadline** passed (lease TTL + drain bound). | Always. |
| **I4** | No request depends synchronously on a coordinator. | Always. |
| **I5** | Every queue is bounded in length, memory and wait (deadline). | Always. |
| **I6** | A write is never retried after an ambiguous outcome unless it carries an idempotency key. Transactions and cursors stay pinned to the object that started them. | Always. |
| **I7** | Idle means billed nothing: sockets closed, alarms stopped, objects able to hibernate. | Zero traffic. |

### Gap found in 2.2 (applies to I1 and I3, must be fixed before 2.2.0 is published)

Lease expiry does not prove a socket closed:
- An object that cannot reach pool-0 caps its gate at the wake share when its lease runs out.
- Its surplus sockets close only after the driver's `maxIdleTimeMS` (20 s).
- Operations already running finish within their deadline (up to 30 s by default).
- pool-0 reclaims the expired lease at the TTL and may grant it to another object.

In a partition (the object alive, pool-0 unreachable), physical sockets can therefore exceed the
budget for up to about 20 s plus the operation deadline. A crash does not hit this, because the
sockets die with the isolate. The fix is **conservative reclamation**:
- An expired lease without a `leave` (drain acknowledgement) keeps counting at its last held size
  for `drainMs = maxIdleTimeMS + max operation budget`.
- The object also starts its drain `drainMs` before its own lease deadline.
- A `leave` carries the held socket count, so a clean release is reusable at once.

Cost: slower reuse after an unclean loss, measured in Phase 2.

## Algorithms

| Concern | Choice | Time | Memory | Why |
|---|---|---|---|---|
| Cell choice (Phase 3) | **Packing plus power of two choices.** Under a low-load threshold, prefer the lowest-numbered active cell (packing, so few cells stay awake). Above it, sample two active cells and pick the less loaded by cached load. | O(1) | O(active cells) | Bounded work at any cell count; load-aware without a global lookup. |
| Phase 1 cell choice (now) | One overflow router over every object of every cell. No extra RPCs: attempts stay bounded by `maxAttempts` (default 2) and the retry budget. | O(cells × size) CPU per request, ≤ 4,096 | O(cells × size) | Simple and correct for few cells. To replace: CPU grows with cells, and a cold isolate probes cell 0 first. |
| Object order inside a cell | 2.2 overflow router (fill, ramp, smooth weighted round robin). | O(size) ≤ 64 | O(size) | Proven, keeps idle cost low. |
| Object budget inside a cell | 2.2 leases: max-min fair, counts held sockets and the sleepers' wake reserve. | O(P log P) per report, P ≤ 64 | O(P) | Proven by randomized simulation and a real mongod. |
| Cell budget | Hierarchical leases with epochs (fencing), a SQLite ledger, acknowledged release, and conservative reclamation (I3). | O(C log C) per report | O(C) | Safe moves between cells. |
| Telemetry | Adaptive: report on a threshold change (load ±10%, a want change, a lease near expiry), otherwise a jittered slow keepalive (5–10 s). | O(1) per report | O(1) | Fewer DO requests; no synchronized bursts. |
| Autoscaling | Database-aware controller (below). | O(C) per tick | O(C) | Kubernetes-style, without copying HPA blindly. |
| Admission | Deadline-aware L0 to L4 (below). | O(1) | Bounded | Overload degrades, never collapses. |

### Autoscaler (Phase 3)

- **Signals:**
  - EWMA arrival rate and latency;
  - in-flight work and queue depth;
  - driver checkout wait;
  - MongoDB errors and saturation (latency over baseline, `ExceededTimeLimit`, pool cleared).
- **Scale up** when arrivals approach active capacity, the database is healthy, and connections are
  free. A predictive step allows for a fast ramp.
- **Hold** when the database is saturated. Scaling then only redistributes; it never adds.
- **Scale down** after a stabilization window (minutes), one cell at a time, by drain.
- **Hysteresis and cooldowns.** New cells must also respect a connection-storm limit: at most N new
  sockets a second per server, across the app.

### Overload ladder (bounded at every level)

| Level | Mechanism | Bound |
|---|---|---|
| L0 | Admission: refuse work that cannot meet its deadline. | O(1), no memory. |
| L1 | Per-object priority queue (exists). | 1,000 per lane, wait ≤ lane `maxWaitMs`. |
| L2 | Cross-cell overflow. | ≤ `maxAttempts` tries plus the retry budget (10%). |
| L3 | **Optional adapter:** durable queue for explicitly deferrable, idempotent writes. | Queue limits apply (per the review: 5,000 msg/s and 25 GB per queue, 14-day retention; verify at build time). Many queues are needed at high rates. Not core. |
| L4 | Degrade: authorized stale cache, otherwise 429/503 with Retry-After from the drain rate. | Immediate. |

## Failure modes

| Failure | Behavior | Guarantee kept |
|---|---|---|
| Object crash | Its sockets die with the isolate. The lease is reclaimed after TTL + drain. | I1, I3 |
| Object partitioned from its coordinator | Drains to the wake share before its lease deadline. The coordinator reclaims only after conservative reclamation. | I1, I3 |
| Cell coordinator restart | The ledger is restored and every stored lease counts until TTL + drain. | I2, I3 |
| Budget root unreachable | Cells keep their lease until it expires, then shrink to their floor. Requests are unaffected. | I2, I4 |
| Mixed versions during a deploy | Protocol range check (exists). The cell count must match (Phase 1 refuses a mismatch). A budget change converges within TTL + drain. | I1, I2 |
| MongoDB primary election | The driver retries reads and writes once (`retryWrites`). The gate backs off on overload errors. The autoscaler holds. | I6 |
| Ambiguous write timeout | Not retried without an idempotency key (exists). | I6 |
| Monitoring sockets | 2 per server per MongoClient, counted in held (exists). A cell's floor includes them. | I1 |
| Sharded cluster | `maxPoolSize` applies per server (mongos), so budgets and held counts are per server. `srvMaxHosts` spreads objects across mongos (Phase 4). | I1 |

## Cost model

Per 30-day month at a sustained rate, Workers Paid list prices:

| Item | Formula | At 1M RPS, 24 h |
|---|---|---|
| Worker requests | rate × 2.592M s × $0.30/M | ≈ $777.6k |
| DO requests (1 per request) | rate × 2.592M s × $0.15/M | ≈ $388.8k |
| DO duration | awake objects × 0.125 GB × seconds × $12.50/M GB-s | Small next to requests |
| Control plane | reports/s × 2.592M s × $0.15/M | Adaptive telemetry keeps this ≪ data plane |

Not included: CPU time, MongoDB, storage, retries and queues. MEP optimizes **cost per successful
operation**. Its levers are fewer DO requests per operation (consolidation exists; cross-request
batching is Phase 5, unimplemented), idle at zero, and no retry amplification.

## Phases and acceptance gates

| Phase | Scope | Gate before the next phase |
|---|---|---|
| **1. Cells** (done, PR) | Static `POOL_CELLS`, equal split, backward compatible. | Unit, real-mongod and workerd tests green. No throughput claim. |
| **2. Distributed correctness** | Conservative reclamation (and the 2.2 fix); hierarchical cell leases; epochs; SQLite ledger; acknowledged drain; reconciliation of held vs granted; budget root. | Property tests: I1–I3 over randomized crash, partition, delay, restart and deploy schedules. Model check of the lease state machine (TLA+ or an exhaustive small-scope search). Real-mongod `$currentOp` never above budget under fault injection. |
| **3. Routing and autoscaling** | P2C plus packing; adaptive telemetry; database-aware autoscaler; storm limit. | Spike test 0 → 10k RPS (fake DB) converges within the objective without oscillation. Retry amplification ≤ 1.1. |
| **4. Topology-aware pooling** | Per-server budgets, mongos, `srvMaxHosts`, read preference (opt-in, documented consistency). | Failover test: a primary election with no budget breach and bounded errors. |
| **5. Throughput and cost** | RPC reuse, cross-request batching, optional queue adapter. | Cost per million successful operations measured before and after. |
| **6. Validation** | Progressive distributed benchmarks from inside Cloudflare, never from a home machine. | **R:** routing throughput with a fake DB at 10k → 100k → 1M RPS. **E:** end-to-end with Atlas at the size the budget allows. Published with p50/p95/p99, successful RPS, CPU, memory, checkout wait, sockets and cost. |

Each gate also runs soak (leaks), rolling-deploy (mixed versions) and saturation (maximum within
the latency objective) tests. The site simulator is updated only from measured models.

## Related

[Algorithms](../algorithms.md) · [Configuration](../configuration.md) · [Sizing and cost](../sizing-and-cost.md)

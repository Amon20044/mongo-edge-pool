# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## Unreleased

## 3.1.0 - 2026-12-19

### Added

- `planFromBudget({ budget, maxPoolSize, objects?, reservedObjects?, maxObjects?, scope?, replicaSetMembers? })`:
  the routing range (how many objects may wake) from a MongoDB connection budget, or the pool size
  for a fixed range. It never throws: an invalid input gives `objects: 0` and a warning, so a typo in
  a Worker var keeps the caller's default instead of taking production down. `scope: 'cluster'`
  counts the monitoring sockets on every member, for Atlas M0 and Flex, whose limit covers the whole
  cluster. ([#15](https://github.com/Amon20044/mongo-edge-pool/issues/15))
- `createIsolateOwner()`, `forwardHop()` and `MAX_FORWARD_HOPS` (3): one owner per isolate for a client
  kept at isolate scope, and the forwarding rule for the other objects. `release(id)` frees the
  client when the owner closes it on idle, so the next object to wake becomes the owner instead of
  waking the old one. ([#18](https://github.com/Amon20044/mongo-edge-pool/issues/18))

### Fixed

- `routeWithOverflow`: a request body without `content-length` (built from a string or buffer, or
  sent chunked) is read up to `maxBufferBytes`. If it fits it is replayable on a second object and
  can wait in the object's queue, and the attempts declare its byte length. A larger body still
  streams to one object, with the bytes read so far replayed first. Checked in workerd
  (`npm run test:workers`, route `/route-body`). ([#17](https://github.com/Amon20044/mongo-edge-pool/issues/17))
- `LOCATION_HINTS` includes `apac-ne` and `apac-se`, so `readPoolConfig` no longer warns about a valid
  hint. `location: 'auto'` now probes 11 regions once per deployment instead of 9.
  ([#19](https://github.com/Amon20044/mongo-edge-pool/issues/19))
- `queue;dur` in Server-Timing only when the request really waited (for a queue slot or for an idle
  close in progress). Before, any measurable delay between admission and the handler was reported
  as queueing.

### Docs

- Move an existing app: the Mongoose example uses `createIsolateOwner` and `forwardHop`, and releases
  the owner when the connection closes on idle (the hand-written owner never let go).
- Sizing and cost: sizing from a connection budget with `planFromBudget`.

## 3.0.0 - 2026-12-12

> **Upgrading from 2.1:** 2.2.0 was never published to npm, so this release also carries its
> changes (the 2.2.0 section below). Read "Changed" first: the default connection reserve, opt-in
> read consolidation and the two-attempt handler path can need action. The npm package contains no
> server binary (`server/` is built from source).

### Validation for this release

Measured on Cloudflare (Singapore) against a MongoDB Atlas shared-tier cluster in AWS
ap-southeast-1, with the stress harness in `bench/cloudflare` (read mix of `findOne`, paged `find`
and a top-20 read; 40 s steps):

| Offered | Delivered | Errors | p50 | p95 | p99 |
|---|---|---|---|---|---|
| 25 req/s | 25 req/s | 0 | 9 ms | 51 ms | 128 ms |
| 50 req/s | 50 req/s | 0 | 7 ms | 51 ms | 94 ms |
| 100 req/s | 99.1 req/s | 0.80%, all `MongoEdgeBusyError` (nothing ran) | 472 ms | 1,497 ms | 2,200 ms |
| 50 req/s, pool Worker redeployed mid-step | 50 req/s | 0 | 9 ms | 47 ms | 161 ms |

The 100 req/s step is the cluster's throttle (that tier serves about 110 operations a second at any
concurrency), not the pool: the refusals are clean, fast and never replayed. The handler path is
exercised by the unit and workerd suites (`npm run check`, `npm run test:workers`) and by the EGL
API on its staging deployment.

Not established by this release, so not claimed: multi-hour soak, throughput with more than one
cell, the adaptive limit under a database throttle (it can open sockets that add no throughput,
v3 O1), and redeploys that Cloudflare defers past the test window (code updates can wait up to
300 s). The remaining gates are in docs/design/v3.md.

### Handler path (createPool, createPoolHost, routeWithOverflow)

- **At most two attempts per request, including any wait.** Only a refusal from admission (`503`
  with the busy marker: the handler never ran) lets the router try a second object. A thrown call,
  a reset, an ordinary `503` or any answer from the handler is never sent again. A body of unknown
  length, or larger than `maxBufferBytes`, makes one attempt. `maxAttempts` above 2 is capped at 2.
- **Bounded queues.** A waiting request is bounded by count (`waitQueue × maxInFlight`), time
  (`maxWaitMs`) and declared body bytes (`maxQueueBytes`, default 8 MiB; a body of unknown length
  cannot wait). An aborted request frees its place and its byte reservation at once.
- **Named lanes:** `serve(request, handler, { queueHere: true })` gives an object outside the pool
  the same bounded queue on its only attempt. `admit: false` still bypasses admission.
- **Rate-aware routing (opt-in):** `createPool(namespace, { objectMaxRps })` with
  `createPoolHost({ reportRps: true })` picks the less loaded of two candidates in the active prefix,
  counting both requests in flight and recent requests per second.
- `planConnections({ reserveConnections })` for static deployments.
- The host reports `waiting`, `queuedBytes` and `refused` in `stats()`.

### Changed (behaviour; may need action)

- **Read consolidation is opt-in.** `mongoEdge({ consolidate })` now defaults to `false`, and pool
  objects share a read only when the request asks for it. Sharing reads across callers is not
  read-your-writes across objects or isolates. To keep the 2.x behaviour, pass `consolidate: true`.
- **A connection reserve is kept by default.** `POOL_RESERVE_CONNECTIONS` (new; default 5% of
  `POOL_MAX_CONNECTIONS`, at least 4) is never leased, and `pool-0` now leases
  `(POOL_MAX_CONNECTIONS − reserve) ÷ POOL_CELLS` (it used the raw total). Set it to `0` for the 2.2
  arithmetic.
- **Connection refusals no longer collapse an object.** A refused or reset connection (`ECONNRESET`,
  `MongoPoolClearedError`, …) no longer counts as slowness in the adaptive limit. The object holds
  at the sockets it has for 15 s instead (playground: 945–1,099 → 1,633–1,989 ok/s at 2,000–3,000/s
  offered on a budget equal to the node limit).
- **Elastic growth jumps to measured demand.** Under pressure an object grows straight to in-flight +
  waiting, capped at its fair share of the leasable budget, then ×1.5 as before (cold-start refusals
  9% → 3% in the playground). Known issue: under a database throttle (Atlas M0) this opens sockets
  that add no throughput (v3 O1).
- **Overloaded objects queue for at most `queueMs`.** New client option `queueMs` (default
  `min(1000, timeoutMs ÷ 4)`), sent as `maxQueueMs`: a call that would queue longer is refused (nothing
  ran) instead of waiting out its whole deadline (playground: goodput within 500 ms at 3,000/s offered
  ~120/s → 1,349/s with `queueMs: 200`).
- Objects report their admission gate's load (`inFlight + waiting` of the gate's limit) rather than
  the host's (`active / 64`), so routers see a full object as full. Its effect is not yet measured.

### Fixed

- An invalid request is checked before admission and never opens a connection; a call's arguments
  are decoded only after it is admitted, so refused calls cost no decode.
- The host's wait queue is O(1) per grant and per timeout (it was O(n), and O(n²) when a full queue
  timed out together).
- Background idle and lag timers no longer keep a Node process alive.

### Added

- **Self-hosted runtime `server/` (mep-server, Rust):** MongoDB over HTTPS+BSON for Workers, Vercel and
  Lambda, run on your own VPS. Built on the official Rust driver, with admission (permits never above
  sockets), `MEP_QUEUE_MS` fast refusal with `Retry-After`, deadlines as `maxTimeMS`, bearer auth, a
  database allowlist, and HTTP/1.1 + HTTP/2. See server/README.md.
- **`mongo-edge-pool/http`:** `mongoEdgeHttp`, the client for mep-server (findOne, find, countDocuments,
  aggregate, insertOne, updateOne, deleteOne). It never retries; uncertain writes throw
  `MongoEdgeAmbiguousWriteError`. See docs/http-client.md.
- `bench/server-load.mjs`, `bench/server-check.mjs`, `bench/server-check-client.mjs`, `bench/percall.mjs`.
- `bench/playground/`: a local stand-in for Cloudflare Durable Objects (one thread per object,
  structured-clone RPC with region latency, overload errors) and Atlas M0 (3-member replica set,
  500 connections per node, 100 ops/s throttle), running MEP's real code and driver.
- `bench/capacity.mjs`: a capacity and queue calculator (Erlang C for ρ < 1, and a discrete-event
  simulation at any load, with exponential, fixed, mixed or empirical service times).
- Opt-in instrumentation (`instrument: true` on `mongoEdge` and `defineMongoObject`): per-attempt RTT,
  object service time, residual, attempts per offered and per accepted call, event-loop lag.
- `isConnectionError` and `Gate.holdAt` in `mongo-edge-pool/admission`.

- **Cells** (`POOL_CELLS`, 1 to 64): more than 64 objects, so a pool is no longer capped near
  64,000 requests a second. Each cell is a pool of `POOL_SIZE` objects that coordinates itself
  (its object 0) and leases `POOL_MAX_CONNECTIONS ÷ POOL_CELLS` connections per node, so the cells
  together stay inside the budget. The Worker fills cell 0 first and spills into the next cell only
  when every object before it is busy. Cell 0's objects keep their names, so one cell behaves
  exactly as before. Pool objects refuse a Worker whose cell count differs from `POOL_CELLS`.
  This is the first step of the scale-out design (docs/design/scale-out.md). It raises how many
  objects can be addressed. It is not a throughput claim: measured numbers come with the
  benchmark gates.

## 2.2.0 - 2026-12-08

> **Upgrading from 2.1:** nothing to change unless you set `POOL_MAX_CONNECTIONS`. It now means
> connections **per node** (what Atlas limits), and with coordination on (the default) objects
> grow and shrink inside leases from `pool-0` instead of each getting a fixed share. Set it to
> about 80% of your tier's per-node limit, minus other apps. Make sure `POOL_SIZE` matches the
> pool size your Worker uses.

### Added

- **Elastic connections.** With `POOL_MAX_CONNECTIONS`, each object's MongoDB connections follow
  its load. It starts at a small share (at most 8, never more than the uncoordinated split), grows
  × 1.5 per second while calls wait and MongoDB's p90 latency stays near its best, backs off × 0.7
  when MongoDB slows or refuses work, and shrinks × 0.75 when it uses under half. The ceiling is
  `maxPoolSize`: half the budget minus 2, between 8 and 100, or `POOL_OBJECT_CONNECTIONS`.
- **Leases in connections.** `pool-0` grants connections, not operations, when
  `POOL_MAX_CONNECTIONS` is set. It counts each awake object as the most of its lease, the sockets
  the driver really has open, and its starting share, plus 2 monitoring sockets. It keeps a
  starting share free for every sleeping object of `POOL_SIZE`, and grants only from what is left.
  Under contention it splits the budget max-min fairly. Randomized tests check that the
  connections open on a node never exceed the budget while objects wake, grow, shrink, drain and
  sleep.
- **Real socket counts.** Objects count operation sockets per node from the driver's
  `connectionCreated` and `connectionClosed` events and report the busiest node on heartbeats, so
  sockets above a smaller lease count until the driver closes them (idle for 20 s). Checked against
  a real server's `$currentOp` and in workerd.
- `stats()`: `clusters[i].connections` is `{ open, limit, wanted, elastic }`; `pool.unit` on
  `pool-0` is `'connections'` or `'operations'`.
- `planElastic()` and `MONITOR_SOCKETS` exports; `POOL_OBJECT_CONNECTIONS` (`objectConnections` in
  `readPoolConfig`).
- `AdaptiveLimit` options `burst`, `shrink`, `floor` and `slackMs`, and `wanted()` and `reset()`.

### Changed

- **Fail safe instead of fail open, in connections.** An object that cannot reach `pool-0` keeps
  its lease until it would have expired (30 s), then drops to its starting share. A restarted
  `pool-0` counts every stored lease for one more lease TTL, since renewals were only in memory.
- Lease hysteresis: while the pool is not contended, a lease that would shrink by less than 20% is
  renewed instead of replaced, so a steady pool writes nothing to storage.
- `DB_GLOBAL_BUDGET` leases are now shared max-min fairly when objects want more than the budget
  (before: first come, first served).

### Fixed

- The adaptive limit could never grow under user-only traffic: the admin lane's reserved slots
  were counted as free, so the limit never looked full. Fullness is now measured against what the
  calling lane may use.
- The adaptive limit backed off on a few milliseconds of timer or network jitter when the best
  latency was very small: overload now needs p90 above 2 × the best latency + 5 ms (`slackMs`).

## 2.1.0 - 2026-12-08

> **Upgrading from 2.0:** nothing to change. Pool objects no longer call the separate
> `MongoCoordinator`; its export still builds. To remove it, delete its export and binding and add a
> migration with your next tag: `{ "tag": "v3", "deleted_classes": ["MongoCoordinator"] }`. Bind the
> pool class as `MONGO_POOL`, or pass `binding: 'NAME'` to `defineMongoObject`.

### Changed

- **The pool coordinates itself.** Object 0 of each pool (`pool-0`) hosts the pool table in memory
  and the leases of a global budget in its own SQLite storage; the other objects send it a heartbeat
  (`coordBeat`) at most once per `beatMs` while they have traffic. One class, one binding, one
  migration. `pool-0` is the object the router fills first, so this adds no extra object, wake or
  duration. Measured in workerd (4 runs, 16,000 calls per mode): no latency difference from running
  without coordination beyond run-to-run noise.
- `coordinator` option: `true` (default), `{ budget, leaseTtlMs, maxPerObject, freshMs }`, or
  `false`. A string (2.0's binding name) is accepted and ignored. New `binding` option (default
  `'MONGO_POOL'`): the class's own binding. A binding that names another class is detected by id and
  reported as `degraded`; no stray object is created and queries keep working.
- `stats()` on `pool-0` includes `pool`: the budget, permits granted and every active object's load.
- Requests carry `from.base`, the object-name prefix, so objects can address `pool-0`.

### Deprecated

- `defineMongoCoordinator` and `MongoCoordinatorOptions`: kept so 2.0 code builds; pool objects no
  longer call it.

### Removed

- The MongoDB pool board (`board` option, `mep_pool` collection). The option is accepted and
  ignored. Coordination writes nothing to MongoDB.
- `MongoEdgeConfigError` for a missing `MONGO_COORDINATOR` binding: no second binding is needed.

## 2.0.0 - 2026-12-08

> **Upgrading from 1.x:** deploy the Worker and the pool objects together (protocol version 2), and
> add the coordinator, which is now required:
>
> ```ts
> import { defineMongoCoordinator } from 'mongo-edge-pool/db';
> export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}
> ```
>
> Bind it as `MONGO_COORDINATOR` and add a new migration,
> `{ "tag": "v2", "new_sqlite_classes": ["MongoCoordinator"] }`, keeping your existing `v1`. Without
> the binding every query fails with `MongoEdgeConfigError`. `find` and `aggregate` now return
> cursors: `await` them as before to get an array.

### Added

- **The coordinator** (`defineMongoCoordinator`): one Durable Object per pool that every pool object
  sends a heartbeat to, at most once per `beatMs` (1 s) while it has traffic and never on a query's
  path. It returns the other objects' load, which pool objects relay to Workers on every reply, and
  with `budget` or `DB_GLOBAL_BUDGET` a lease that caps the object's gate. Leases and placement are
  stored; the pool table is in memory. It sleeps with the pool. If it is unreachable, objects keep
  serving on their last lease and report `degraded`.
- **Every driver method.** Typed index, search-index, rename, drop and options methods; any other
  collection or database method with `run(name, ...args)`, or by name in JavaScript.
  `db.command`, `listCollections`, `createCollection`, `dropCollection`, `renameCollection`, `stats`.
  Driver handles in results become `{ name }`.
- **Cursors.** `find`, `aggregate`, `listIndexes`, `listCollections` return a chainable cursor
  (`sort`, `limit`, `skip`, `project`, `hint`, … and `apply` for any other). `await` it or
  `toArray()` for an array, `next()` for the first document, or `for await` to stream server-side
  pages with no size limit; breaking out closes the cursor, and idle cursors close after
  `cursorIdleMs`.
- **Interactive transactions.** `db.transaction(async (tx) => …)`, pinned to one object, with
  retries on `TransientTransactionError` and commit retries on `UnknownTransactionCommitResult`;
  idle transactions abort after `transactionIdleMs`.
- **Idempotency keys.** `{ idempotencyKey }` on a write runs it at most once, even for simultaneous
  duplicates; keys expire by TTL index.
- **Load balancing regimes.** Fill first, then a proportional ramp between `rampRatio` (0.6) and
  `busyRatio` (0.85), smooth weighted round robin by free capacity when every object is loaded, and
  rotation when every object is busy.
- **Waiting when full.** When every object is full, calls queue in the objects in round robin,
  bounded by the object's `waitQueue` (8 × in-flight limit) and the call's deadline, instead of
  failing. `waitWhenFull: false` keeps the old behavior.
- `location: 'auto'` (and `POOL_LOCATION=auto`): measures the 9 location hints once per deployment
  and keeps the lowest round trip.
- `bsonBinaryCodec(BSON)`: BSON bytes on the wire instead of Extended JSON.
- **The HTTP pool waits too.** `createPool` / `routeWithOverflow` send one last attempt marked
  `x-edge-pool-wait` when every object tried is full, and `createPoolHost` queues it FIFO
  (`waitQueue`, `maxWaitMs`) instead of a 503. Bodies over `maxBufferBytes` (1 MiB) stream to one
  object instead of being buffered. `label` names objects in Server-Timing.
- `keepWarm(n)` for cron triggers;
  `analytics` for Workers Analytics Engine; more counters in `stats()`.
- `LeaseClient` fails open: keeps its lease or falls back to `failOpen.permits`, backs off, renews
  in the background, and exposes `degraded`.
- The MongoDB pool board (`board`), one row per object in `mep_pool`, for running without a
  coordinator or mirroring its table.
- Tests: contest-style router, coordinator and lease tests; a real replica-set suite for cursors,
  transactions, idempotency, dynamic methods, placement and overload; workerd end-to-end routes for
  all of them and load runs (every one of 91,200 calls served across 6 runs, see Benchmarks).

- **Priority lanes at the door.** Admin calls may use `adminReserve` (4) in-flight slots above the
  limit, so they get into an object that user traffic has filled; `batch` and `background` stop
  at 75% and 50% of it (`laneShares`).
- **Deadlines reach MongoDB.** Reads get `maxTimeMS` from the time the caller still waits, so a
  timed-out query stops on the server too.
- **Idempotency keys in `db.batch` and transactions**, checked and stored in the same transaction.
- **Streams resume.** A stream sorted by `_id` continues after the object holding its cursor
  restarts or a page times out; other streams fail with `MongoEdgeCursorLost`.
- Cursors also have the driver's `next()`, `hasNext()` and `close()`.
- `maxReplyBytes` (30 MiB, under the 32 MiB Workers RPC limit) and `pageBytes` (4 MiB per page).

### Changed

- Objects answer protocol versions 1 and 2, so a Worker of the previous release keeps working
  during a gradual deployment.
- Protocol version 2. Queries a 1.x Worker sends to a 2.x object (or the reverse) are refused with
  `MongoEdgeProtocolError`.
- `find` and `aggregate` return cursors (thenable: `await` still gives an array).
- Methods MEP does not know are allowed and count as writes; `watch`, `constructor` and names that
  start with `_` are refused before a connection opens.

### Fixed

- A burst larger than the pool's in-flight limits was mostly refused (73% in the workerd load run);
  it is now served.
- `POOL_LOCATION=auto` was rejected by `readPoolConfig`.
- Two isolates of one deployment could both run the placement measurement.
- Loads relayed by the coordinator no longer mark objects busy: they were up to seconds old and
  raised tail latency 2% to 27% in the workerd load runs. Only an object's own reply does.


## 1.1.0 - 2026-12-07

> **Upgrading from 1.0.0:** create the pool host per Durable Object instance (a class field), not at
> module scope. Cloudflare ties sockets to the Durable Object that opened them; when two objects
> shared an isolate, the second one failed with "Cannot perform I/O on behalf of a different Durable
> Object", and writes could be lost. The 1.0.0 docs and example taught the module-scope pattern. The
> new `mongo-edge-pool/db` client does the right thing for you.

### Added

- `mongo-edge-pool/db`: a dependency-injected, driver-shaped client. `defineMongoObject({ base:
  DurableObject, MongoClient })` returns the pool object class; `mongoEdge({ pool, uri }).db(name)`
  returns collections with the driver's methods. Queries cross Workers RPC as Extended JSON.
  Batches and transactions with `db.batch()`. Typed and untyped bindings both work, and the class
  keeps the Durable Object brand.
- Algorithms on the db path: query consolidation (single flight), micro-batching of `_id` lookups
  and inserts, CoDel-style refusal while a standing queue exists, hedged reads after the recent p95
  within a 5% budget, a retry budget for overflow, deadline propagation, and warm-up of the next
  object ahead of need.
- Building blocks in `mongo-edge-pool/admission`: `Semaphore` (weighted, FIFO), `SojournMonitor`,
  `LatencyHistogram`, `SingleFlight`, `Batcher`, `RetryBudget`, `MinHeap`, `selectKth`, `quantile`.
- `planConnections()` and the `POOL_MAX_CONNECTIONS` and `POOL_REPLICA_MEMBERS` settings: derive
  `maxPoolSize` from a cluster-wide connection budget, counting deploy overlap.
- `PoolHost.tryRun()`, `active` and `limit`; `parseLoad`/`formatLoad` with queue delay; router
  `observeLoad`, warm-ahead and retry budget.
- Docs: Database client, Algorithms, Configuration.

### Changed

- `AdaptiveLimit` finds its p90 by quickselect: expected O(n) per window instead of O(n log n).
- `LeaseTable` keeps a running total and a lazy-deletion min-heap of expiries: grant and renew are
  O(log E) instead of O(E).
- `ExecutorRouter.pick()` samples healthy executors: expected O(1) instead of O(K).

### Changed

- The source is now strict TypeScript 7 (`isolatedDeclarations`, `exactOptionalPropertyTypes`,
  `erasableSyntaxOnly`). The package ships compiled ES modules in `dist/` with generated type
  declarations and source maps, so the types can no longer drift from the code. Plain JavaScript
  projects use it exactly as before. The public API is unchanged.
- The types no longer require `@cloudflare/workers-types`: Durable Object bindings and storage are
  described by their shape, so `wrangler types` projects work too. `createPool` keeps the stub type of
  your namespace, so RPC methods on `pool.object(name)` stay typed.
- A single-attempt request (`maxAttempts` 1) streams its body instead of buffering it.

### Fixed

- Durable Object side: one client per object instance, never per isolate (see the upgrade note).
  The docs, the example Worker, Mongoose (now `createConnection()`) and Express (now
  `AsyncLocalStorage`) examples follow it, and a new end-to-end test (`npm run test:workers`) runs
  the client inside workerd against a real MongoDB in CI.
- `PriorityAdmission`: a limit at or below the reserves of more important lanes (for example a limit
  of 2 with the default admin reserve of 2) left the other lanes no usable slot, so their requests
  waited out `maxWaitMs` on an idle gate. Reserves now never take the last slot.
- `LeaseClient`: a granted lease lowered the adaptive ceiling but not the current limit, so the next
  adaptive decrease could set the gate above the lease. `Gate.capAt()` now lowers both.
- `createLeaseCoordinator` accepts `base: DurableObject`. Cloudflare allows the RPC calls that
  `LeaseClient` makes only on classes that extend it.

## 1.0.0 - 2026-12-07

### Added

- `createPool`: routes requests from a Worker into a pool of Durable Objects. It fills `pool-0` first,
  overflows to the next object only while earlier objects report they are busy, and retries a refused
  request on the next object.
- `createPoolHost`: owns the database client in a Durable Object, refuses requests above
  `maxInFlight` before they run, and closes the client after `idleMs` without work so the object can
  hibernate.
- `readPoolConfig`: reads and validates `POOL_*` variables, and never throws.
- `edgeClientOptions`: `MongoClient` options for a client owned by a Durable Object.
- `Server-Timing` entries: `edge`, `overflow`, `object`, and `queue`.
- Building blocks: `createOverflowRouter`, `routeWithOverflow`, `createIdleShutdown`,
  `createConnection`, and header helpers.
- `mongo-edge-pool/admission`: priority lanes, an adaptive limit, operations budgets, an executor
  router, and a global budget leased from a coordinator object.
- TypeScript declarations for both entry points.
- An example Worker, integration tests against a real MongoDB server, and documentation.

### Changed

- The admission module moved to `mongo-edge-pool/admission`, and the default `rating` lane is now
  named `batch`.

### Fixed

- A request waiting in an admission queue keeps a Node.js process alive until it is granted or
  refused. Its timeout timer was unreferenced, so a process could exit with the request still
  waiting.

## 0.1.0

- Admission control and leased capacity for MongoDB on Workers.

<div align="center">

<img src="docs/assets/hero.svg" alt="Isometric diagram: client devices send requests to four Cloudflare Worker isolates, which route them into a pool of Durable Objects. pool-0 serves first, pool-1 and pool-2 take overflow, idle objects sleep, and an admin object has its own lane. Awake objects keep warm connections to a MongoDB replica set." width="100%">

<img src="docs/assets/mark.svg" alt="" width="72" height="72">

# MEP: Mongo Edge Pool

**Hyperdrive-style connection pooling for MongoDB on Cloudflare Workers.**
Warm connections in Durable Objects, a pool that scales to zero, and backpressure instead of overload.

[Website](https://mep.heyamon.com) · [Docs](https://mep.heyamon.com/docs/) · [Give the docs to your AI](https://mep.heyamon.com/llms-full.txt)

[![CI](https://github.com/Amon20044/mongo-edge-pool/actions/workflows/ci.yml/badge.svg)](https://github.com/Amon20044/mongo-edge-pool/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Dependencies: 0](https://img.shields.io/badge/dependencies-0-brightgreen.svg)
![Types: included](https://img.shields.io/badge/types-included-blue.svg)

[Documentation](https://mep.heyamon.com/) · [Quick start](#quick-start) · [How it works](#how-it-works) · [API](#api) · [Configuration](#configuration) · [Example](examples/worker-mongodb)

</div>

---

## Upgrading to 3.0

`npm install mongo-edge-pool@3`. Coming from 2.x, check three things (details in the changelog):

- the connection budget is smaller by the default reserve (`POOL_RESERVE_CONNECTIONS`);
- read consolidation is off unless you pass `consolidate: true` (sharing a read across callers is
  not read-your-writes);
- the handler path makes at most two attempts, the last of which may queue, and only a refusal
  that proves nothing ran is ever sent again.

## Why

A Worker cannot keep a TCP connection between requests. Connecting to MongoDB per request costs a
TLS handshake, authentication and server selection (often 100–300 ms) and floods the cluster with
connections as Workers scale out. [Hyperdrive](https://developers.cloudflare.com/hyperdrive/) solves
this for Postgres and MySQL, not MongoDB, and the Atlas Data API has been retired.

A **Durable Object** can keep a connection open. `mongo-edge-pool` turns that into a production pool:

| | |
|---|---|
| <img src="docs/assets/icons/cable.svg" width="18" height="18" alt=""> **Warm connections** | Each pool object holds one `MongoClient` and shares it with every request it serves. |
| <img src="docs/assets/icons/moon.svg" width="18" height="18" alt=""> **Scale to zero** | With no traffic, no object is awake: an idle object closes MongoDB and hibernates, so you pay nothing. |
| <img src="docs/assets/icons/split.svg" width="18" height="18" alt=""> **Load balancing** | `pool-0` first; a ramp to the next object at medium load; weighted round robin at high load; a bounded wait, round robin, when all are full. |
| <img src="docs/assets/icons/layers.svg" width="18" height="18" alt=""> **Bounded connections** | Your cluster sees at most `objects × maxPoolSize` sockets, however far Workers scale. |
| <img src="docs/assets/icons/circle-slash.svg" width="18" height="18" alt=""> **Backpressure** | A full object refuses work *before running it*, so the Worker safely retries elsewhere, even writes. |
| <img src="docs/assets/icons/shield-check.svg" width="18" height="18" alt=""> **Lanes** | Admin or write-serializing traffic runs on named objects outside the pool, never queued behind users. |
| <img src="docs/assets/icons/activity.svg" width="18" height="18" alt=""> **Observability** | `Server-Timing` on every response: which object answered, where it runs, queueing, overflow. |

Zero dependencies. Bring your own driver: the official `mongodb` driver, Mongoose, or anything with
a connect/close pair. Extracted from the API of [Evolve Gamer League](https://github.com/Amon20044),
an esports platform, where it carries the backend's MongoDB traffic.

## Quick start

```sh
npm install mongo-edge-pool mongodb
```

**`src/index.ts`**: two classes for the Durable Object side, one line for the `db`.

```ts
import { DurableObject } from 'cloudflare:workers';
import { MongoClient, BSON } from 'mongodb';
import { readPoolConfig } from 'mongo-edge-pool';
import { defineMongoObject, mongoEdge } from 'mongo-edge-pool/db';

// The pool object holds warm connections and sleeps when idle. Its first object, pool-0, also
// coordinates the pool: every object's load, and an optional global budget in its SQLite.
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}

export default {
  async fetch(request, env, ctx) {
    // Before: const db = new MongoClient(env.MONGODB_URI).db('shop');   (a new connection per request)
    const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, waitUntil: (p) => ctx.waitUntil(p), ...readPoolConfig(env) }).db('shop');

    // Every driver method: cursors, transactions, commands, indexes.
    const items = await db.collection('items').find({ inStock: true }).sort({ price: 1 }).limit(20);
    for await (const log of db.collection('logs').find({ day: '2026-12-08' })) { /* streamed in pages */ }
    await db.transaction(async (tx) => {
      await tx.collection('stock').updateOne({ _id: 'pen' }, { $inc: { qty: -1 } });
      await tx.collection('orders').insertOne({ sku: 'pen' });
    });
    return Response.json(items);
  },
};
```

**`wrangler.jsonc`**

```jsonc
{
  "name": "my-api",
  "main": "src/index.ts",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],          // the MongoDB driver needs Node.js APIs
  "durable_objects": {
    "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool"] }],
  "vars": { "POOL_SIZE": "4", "POOL_LOCATION": "weur" } // near your cluster, or "auto"
}
```

```sh
npx wrangler secret put MONGODB_URI
npx wrangler deploy
```

Behind that one line, the client sends each query to `pool-0` while it is lightly loaded, spills a
growing share to the next object at medium load, spreads by weighted round robin at high load, and
waits its turn in round robin when every object is full, instead of failing. It hedges slow reads,
wakes the next object ahead of need and passes a deadline. The object shares identical reads,
batches `_id` lookups, and bounds its queue. `pool-0` tells every object, and through it every
Worker, how loaded the others are. See [Database client](docs/database-client.md),
[Architecture](docs/architecture.md#pool-coordination) and [Algorithms](docs/algorithms.md).

**Already have an app** (Mongoose, Express, Hono)? Run the whole app inside the pool and keep every
query as it is: [Move an existing app](docs/existing-app.md) is the recommended setup.

Prefer to write the Durable Object yourself? The lower-level `createPool` and `createPoolHost` API
below gives you the same pool around your own handler. A complete example is in
[`examples/worker-mongodb`](examples/worker-mongodb).

## How it works

### The topology

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "ui-sans-serif, system-ui", "lineColor": "#64748b", "primaryTextColor": "#0f172a"}}}%%
flowchart LR
    C([Clients]):::client --> W

    subgraph CF [Cloudflare]
        W["Worker<br/><code>createPool()</code><br/>stateless router"]:::worker
        subgraph P [Pool: wakes on demand, sleeps when idle]
            P0["pool-0<br/>MongoClient"]:::hot
            P1["pool-1<br/>MongoClient"]:::warm
            PN["pool-N<br/>asleep"]:::sleep
        end
        A["admin<br/>named object"]:::admin
    end

    W -- "1st choice" --> P0
    W -. "overflow while pool-0 is busy" .-> P1
    W -. "only under heavy load" .-> PN
    W -- "/admin/*" --> A

    P0 <== "warm sockets" ==> DB[("MongoDB<br/>Atlas or self-hosted")]:::db
    P1 <== "warm sockets" ==> DB
    A <== "warm sockets" ==> DB

    classDef client fill:#ede9fe,stroke:#7c3aed,stroke-width:2px,color:#4c1d95
    classDef worker fill:#ffedd5,stroke:#f97316,stroke-width:2px,color:#7c2d12
    classDef hot fill:#dcfce7,stroke:#16a34a,stroke-width:2px,color:#14532d
    classDef warm fill:#fef9c3,stroke:#ca8a04,stroke-width:2px,color:#713f12
    classDef sleep fill:#f1f5f9,stroke:#94a3b8,stroke-width:2px,color:#64748b,stroke-dasharray: 5 4
    classDef admin fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a8a
    classDef db fill:#d1fae5,stroke:#059669,stroke-width:3px,color:#064e3b
    style CF fill:#fff7ed,stroke:#fb923c,stroke-width:1px,color:#9a3412
    style P fill:#f0fdf4,stroke:#4ade80,stroke-width:1px,color:#166534
```

- The **Worker** is stateless. It routes each request into the pool and strips the pool's internal
  headers before answering.
- Each **pool object** is a Durable Object that opens one `MongoClient` on its first request and
  reuses it for every request after that.
- **Named objects** (`pool.object('admin')`) sit outside the pool. Use them for traffic that must
  never wait behind users, or for writes that must go through a single writer.

### A request's path

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "ui-sans-serif, system-ui", "actorBkg": "#ffedd5", "actorBorder": "#f97316", "actorTextColor": "#7c2d12", "signalColor": "#334155", "signalTextColor": "#0f172a", "noteBkgColor": "#ede9fe", "noteBorderColor": "#7c3aed", "noteTextColor": "#4c1d95", "activationBkgColor": "#dcfce7", "sequenceNumberColor": "#ffffff"}}}%%
sequenceDiagram
    autonumber
    participant W as Worker
    participant P0 as pool-0
    participant P1 as pool-1
    participant DB as MongoDB

    W->>P0: request (pool-0 is always tried first)
    alt pool-0 has room
        rect rgb(220, 252, 231)
        P0->>DB: query on the warm client
        DB-->>P0: result
        P0-->>W: 200 · x-edge-pool-load: 12/64
        end
    else pool-0 is at maxInFlight
        rect rgb(254, 226, 226)
        P0-->>W: 503 · x-edge-pool-busy: 1 (nothing ran)
        Note over W: skip pool-0 for 2 s in this isolate
        end
        rect rgb(254, 249, 195)
        W->>P1: the same request, body intact
        P1->>DB: query
        DB-->>P1: result
        P1-->>W: 200 · x-edge-pool-load: 3/64
        end
    end
    Note over W: strip x-edge-pool-* headers<br/>add Server-Timing: edge;desc="pool-1", overflow;desc="2"
```

An object reports its load on every response. When it nears its limit (`busyRatio`, 85 % by
default) or refuses a request, the Worker isolate skips it for `hintTtlMs` and new requests overflow
to the next object. The hints are per isolate and cost nothing to share. A stale hint costs at most one
refused attempt, because **the object always makes the final admission decision, before running any
work**. That is what makes retrying a write on another object safe.

### An object's life: scale to zero

```mermaid
%%{init: {"theme": "base", "themeVariables": {"fontFamily": "ui-sans-serif, system-ui", "lineColor": "#64748b"}}}%%
stateDiagram-v2
    direction LR
    [*] --> Asleep
    Asleep --> Connecting: first request
    Connecting --> Serving: MongoClient connected
    Serving --> Serving: requests (shared client)
    Serving --> IdleTimer: last request ends
    IdleTimer --> Serving: new request (timer cancelled)
    IdleTimer --> Closing: idleMs with no work
    Closing --> Asleep: client closed, no sockets or timers left
    note right of Asleep
        hibernated: not billed
    end note
    note right of Closing
        a request arriving now waits for
        the close, then reconnects
    end note

    classDef asleep fill:#e2e8f0,stroke:#64748b,stroke-width:2px,color:#334155
    classDef connecting fill:#dbeafe,stroke:#2563eb,stroke-width:2px,color:#1e3a8a
    classDef serving fill:#dcfce7,stroke:#16a34a,stroke-width:3px,color:#14532d
    classDef idle fill:#fef9c3,stroke:#ca8a04,stroke-width:2px,color:#713f12
    classDef closing fill:#ffe4e6,stroke:#e11d48,stroke-width:2px,color:#881337
    class Asleep asleep
    class Connecting connecting
    class Serving serving
    class IdleTimer idle
    class Closing closing
```

Cloudflare bills a Durable Object while it is
[running or kept in memory](https://developers.cloudflare.com/durable-objects/platform/pricing/),
and an open socket or a pending timer keeps it there. A `MongoClient` holds both: sockets and
monitoring heartbeats. Left open, every object that ever woke would stay awake around the clock.
`createPoolHost` counts the work in flight and closes the client after `idleMs` of quiet (with up
to 20 % jitter, so objects woken together close apart). With nothing left open, the object
hibernates. A request that arrives during a close waits for it to finish, then reconnects, so no
request ever runs on a connection that is being torn down.

## API

- `mongo-edge-pool/db`: the dependency-injected client (`mongoEdge`, `defineMongoObject`). See
  [Database client](docs/database-client.md).
- `mongo-edge-pool`: the pool itself, for your own Durable Object. Documented below.
- `mongo-edge-pool/admission`: admission control and the algorithm building blocks. See
  [Admission control](docs/admission.md) and [Algorithms](docs/algorithms.md).

Written in strict TypeScript; types are included.

### `createPool(namespace, options?)`: Worker side

| Option | Default | |
|---|---|---|
| `size` | `4` | Most objects that may wake. A ceiling, not a number of always-on servers. |
| `maxAttempts` | `2` | Total handler attempts including any wait, capped at two. |
| `busyRatio` | `0.85` | Load (`active / limit`) at which the router starts skipping an object. |
| `hintTtlMs` | `2000` | How long a busy hint is trusted. |
| `location` | none | [Location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) for new objects. Use the one nearest your cluster. |
| `prefix` | `'pool'` | Object names: `pool-0`, `pool-1`, … |
| `objectMaxRps` | off | Choose between two candidates using load and recent deliveries. Enable `reportRps` on the host. |
| `waitWhenFull` | `true` | Allow the final attempt to wait within the host limits. |
| `waitMs` | `10000` | How long that request may wait for a slot. |
| `maxBufferBytes` | `1 MiB` | Bodies up to this size are buffered so a refused request can be retried. A body without `content-length` is read up to this size to learn its length. Larger bodies stream to one object, marked to wait. |

Returns `{ fetch(request), object(name), stub(index), strip(response), warm(url?), size }`:

- `fetch` routes into the pool.
- `object(name)` returns a named object outside the pool. Pass its responses through `strip()`.
- `warm()` wakes every pool object and opens its connection, for example before a known traffic spike.

### `createPoolHost(options)`: Durable Object side

Create **one per Durable Object instance**, as a field of your class (`host = createPoolHost({...})`),
never at module scope: Cloudflare ties sockets to the object that opened them, and another object in
the same isolate may not use them.

| Option | Default | |
|---|---|---|
| `open` | required | `() => Promise<client>`, for example `new MongoClient(...)` plus `connect()`. |
| `close` | required | `(client) => Promise<void>`, for example `client.close()` or `conn.close()` for a Mongoose `createConnection()`. |
| `idleMs` | `60000` | Quiet time before closing so the object can hibernate. |
| `maxInFlight` | `64` | Requests run at once. The next one is refused with `503` before it runs, unless it is marked to wait. |
| `waitQueue` | `8` | A request marked to wait (every object was full) queues FIFO for a slot; at most `waitQueue × maxInFlight` wait. `0` refuses. |
| `reportRps` | `false` | Report recent request rate to the router. |
| `maxQueueBytes` | 8 MiB | Cap total declared body bytes waiting. Bodies of unknown length cannot queue (`routeWithOverflow` declares the length of any body it buffered). |
| `maxWaitMs` | `10000` | The longest a marked request waits before it gets the `503`. |
| `busyBody` | generic | `({ active, limit, request }) => body`: the refusal in your API's error format. |
| `timing` | `true` | Add `object;dur` and `queue;dur` to `Server-Timing`. |
| `onEvent` | no-op | `'closed'` after an idle close, `'close-failed'` with `{ error }`. |

Returns:

- `serve(request, handler, { admit })` serves one request. Pass `queueHere: true` to queue at a named object.
  Setting `admit: false` bypasses admission limits.
- `run(fn)` runs counted work (alarms, RPC methods) with the client.
- `client()` returns the open client.
- `close()` closes it now.
- `stats()` reports the current state.

### `readPoolConfig(env, { prefix = 'POOL_', defaults })`

Reads and validates the [settings](#configuration) from Worker vars. An invalid value falls back to
its default and is listed in `warnings`; it never throws, because a typo in a var must not take
production down.

### `edgeClientOptions(overrides?)`

`MongoClient` options for a client owned by a Durable Object. Any of them can be overridden.

| Option | Value | Why |
|---|---|---|
| `minPoolSize` | `0` | Idle sockets would keep the object awake. |
| `maxPoolSize` | `8` | Small: objects × pool is your cluster budget. With `POOL_MAX_CONNECTIONS`, objects grow and shrink inside leases instead. |
| `maxConnecting` | `≤ 2` | Avoids connection storms when an object wakes under load. |
| `waitQueueTimeoutMS` | `5000` | Fail fast instead of piling up. |

### Building blocks

For custom setups the pieces are exported too:

- `createOverflowRouter`, `routeWithOverflow`, `busyResponse`, `withLoad`, `stripPoolHeaders`, `parseLoad`
- `createIdleShutdown`
- `createConnection`
- `withServerTiming`, `objectLocation`
- `planFromBudget`: how many objects may wake for a connection budget, or the pool size for a fixed
  number. It never throws (see below).
- `createIsolateOwner`, `forwardHop`, `MAX_FORWARD_HOPS`: one owner per isolate for a client kept at
  isolate scope (see below).

#### Sizing from a connection budget: `planFromBudget`

```js
import { planFromBudget } from 'mongo-edge-pool';

// 154 sockets per replica-set member for this app, pools of 8, 3 objects outside the routing range.
const plan = planFromBudget({ budget: 154, maxPoolSize: 8, reservedObjects: 3 });
// { objects: 12, maxPoolSize: 8, connections: 150, fits: true, warnings: [] }
const shards = plan.objects || 2; // 0 means the input was invalid: keep your default, log plan.warnings
```

Each object that may wake owns one client: `maxPoolSize` operation sockets plus 2 monitoring
sockets on each member. `budget` is per member by default (dedicated Atlas tiers, self-hosted).
Atlas M0 and Flex limit the whole cluster, so pass `scope: 'cluster'` and every member's monitors
are counted. Pass `objects` to fix the number of objects; the budget then lowers `maxPoolSize`. The
plan counts no deploy overlap, so keep that headroom outside `budget`.

#### A client at isolate scope: `createIsolateOwner`

Objects of one class can share an isolate, and a socket belongs to the object that opened it. If
you keep the client at module scope (a Mongoose connection, an app loaded once), only one object
may use it:

```js
import { createIsolateOwner, forwardHop, busyResponse } from 'mongo-edge-pool';
const owner = createIsolateOwner(); // module scope, next to the client

export class Shard extends DurableObject {
  async fetch(request) { return this.serveFor(request, 0); }
  async serveFor(request, hops) {
    const ownerId = owner.claim(this.ctx.id.toString()); // null: this object owns the client
    if (ownerId === null) return host.serve(request, handler);
    const stub = this.env.SHARD.get(this.env.SHARD.idFromString(ownerId));
    return forwardHop(hops, () => stub.serveFor(request, hops + 1), () => busyResponse({ active: 0, limit: 0 }));
  }
}
// In the idle-shutdown close callback, after closing the client: owner.release(this.ctx.id.toString())
```

`release` keeps scale to zero intact: once the owner has closed its client, the next object to
wake becomes the owner instead of waking the old one. A call that reaches an evicted owner now
running in another isolate is forwarded again, at most `MAX_FORWARD_HOPS` (3) times, then refused.

The optional [`mongo-edge-pool/admission`](docs/admission.md) entry point adds:

- priority lanes with reserved capacity
- an adaptive (AIMD) in-flight limit
- ops-per-second budgets
- a global budget leased from a coordinator object

## Configuration

All settings are optional Worker vars, read by `readPoolConfig(env)`:

| Var | Default | Range | Meaning |
|---|---|---|---|
| `POOL_SIZE` | `4` | 1–64 | Most objects that may wake. |
| `POOL_IDLE_MS` | `60000` | 1 s – 15 min | Quiet time before an object closes MongoDB and hibernates. |
| `POOL_MAX_INFLIGHT` | `64` | 1–4096 | Requests one object runs at once. |
| `POOL_OVERFLOW_ATTEMPTS` | `2` | 1–64 | Handler requests use at most two attempts, capped at `POOL_SIZE`. |
| `POOL_BUSY_HINT_MS` | `2000` | 100 ms – 60 s | How long a busy object is skipped. |
| `POOL_BUSY_RATIO` | `0.85` | 0.1–1 | Load at which an object counts as busy. |
| `POOL_LOCATION` | none | a location hint | Where new objects are created. |

## Server-Timing

Every response carries timings you can read in browser dev tools or your logs:

```
Server-Timing: object;dur=41.2;desc="SIN", edge;dur=58.9;desc="pool-1", overflow;desc="2"
```

| Entry | Meaning |
|---|---|
| `edge` | The whole request inside the Worker, and the object that answered it. |
| `overflow` | A busy object refused the request; this is how many objects were tried. |
| `object` | Time inside the Durable Object, and the Cloudflare location it runs in. |
| `queue` | Time spent waiting for an idle close to finish. |

## Using Mongoose, Hono, or Express

The handler can be anything that returns a `Response`. With Mongoose:

```js
import mongoose from 'mongoose';

host ??= createPoolHost({
  open: () => mongoose.connect(env.MONGODB_URI, edgeClientOptions({ autoIndex: false })),
  close: () => mongoose.disconnect(),
  ...readPoolConfig(env),
});
```

More in [docs/frameworks.md](docs/frameworks.md): Hono, Express through `httpServerHandler`, and
running a whole existing API inside the pool.

## Production notes

- **Location matters most.** A query pays the distance between the object and your cluster.
  Set `POOL_LOCATION` to the region nearest your cluster, and check `object;desc` in `Server-Timing`.
- **Size the cluster budget.** Total sockets ≈ `POOL_SIZE × maxPoolSize` plus every named object,
  scripts and other services. Leave headroom for deploys. See [sizing and cost](docs/sizing-and-cost.md).
- **After a deploy**, warm objects can keep serving the previous code for a few minutes while
  Cloudflare restarts them. Make changes backward compatible across one deploy.
- **CPU-heavy work** blocks the object's single thread for every request it serves. Keep handlers
  I/O bound, or give heavy work its own named object.
- **Indexes and migrations** belong in a deploy step, not in an object's startup. Turn off Mongoose
  `autoIndex` in objects.

More in [docs/operations.md](docs/operations.md): warming before a traffic spike, monitoring, and
troubleshooting.

## Documentation

| | |
|---|---|
| [Website](https://mep.heyamon.com/) | An overview with a live model of the pool. |
| [Get started](docs/get-started.md) | Four steps from install to deploy. |
| [Database client](docs/database-client.md) | `mongoEdge` and `defineMongoObject`: every driver method, cursors, transactions, idempotency keys, options, errors. |
| [Architecture](docs/architecture.md) | Coordination layers, design decisions, invariants and trade-offs. |
| [Algorithms](docs/algorithms.md) | Every algorithm, where it runs, and its time and memory cost. |
| [Configuration](docs/configuration.md) | Every setting and its battle-tested default. |
| [Benchmarks](docs/benchmarks.md) | Measured results, their limits, and how to benchmark your own Worker. |
| [Sizing and cost](docs/sizing-and-cost.md) | Connections, objects, the Atlas tier, and what scale to zero saves. |
| [Frameworks](docs/frameworks.md) | Mongoose, Hono, Express, an existing app. |
| [Operations](docs/operations.md) | Deploys, warm-up, monitoring, troubleshooting. |
| [Admission (advanced)](docs/admission.md) | Lanes, adaptive limits, budgets, leases. |
| [`llms.txt`](llms.txt) | This project for AI assistants. The website also serves [`llms-full.txt`](https://mep.heyamon.com/llms-full.txt). |

## Contributing

Issues and pull requests are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) first. Report security
issues privately, as described in [SECURITY.md](SECURITY.md).

```sh
npm install
npm test                  # unit tests (no network)
npm run test:integration  # against a real MongoDB (mongodb-memory-server)
npm run typecheck
```

## License

[MIT](LICENSE). Icons from [Lucide](https://lucide.dev) ([ISC](https://github.com/lucide-icons/lucide/blob/main/LICENSE)).

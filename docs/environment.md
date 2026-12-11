---
title: "Environment variables and bindings for MongoDB on Workers"
navTitle: Environment variables
description: Every environment variable, binding and setting MEP reads, whether it is required or optional, its default, where to find the value, and how to set it with Wrangler.
---

# Environment variables

This page lists everything MEP reads from your Worker's environment: the one secret you must set,
the bindings and flags your Wrangler configuration needs, and the optional variables that tune the
pool. Every optional value has a battle-tested default, so a new project needs only the required
items.

## At a glance

| Name | Needed | Default | Where to get the value |
|---|---|---|---|
| `MONGODB_URI`<br><small>Secret</small> | <span class="need req">Required</span> unless you pass `uri` in code | none | Atlas → your cluster → **Connect** → **Drivers**. [How](#mongodb-uri-secret) |
| `MONGO_POOL`<br><small>Durable Object binding</small> | <span class="need req">Required</span> | none | Add it in `wrangler.jsonc`; another name needs `binding`. [How](#mongo-pool-durable-object-binding) |
| `nodejs_compat`<br><small>Compatibility flag</small> | <span class="need req">Required</span> | none | Add it in `wrangler.jsonc`. [How](#nodejs-compat-compatibility-flag) |
| `new_sqlite_classes`<br><small>Migration</small> | <span class="need req">Required</span> | none | Add it in `wrangler.jsonc`. [How](#migration-new-sqlite-classes) |
| `POOL_LOCATION`<br><small>Variable</small> | <span class="need rec">Recommended</span> | Cloudflare decides | Your Atlas cluster's region, or `auto`. [Map it](#pool-location) |
| `POOL_SIZE`<br><small>Variable</small> | <span class="need opt">Optional</span> | `4` | Your peak traffic. [Sizing and cost](sizing-and-cost.md) |
| `POOL_IDLE_MS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `60000` | How long to keep a connection after the last query |
| `POOL_MAX_INFLIGHT`<br><small>Variable</small> | <span class="need opt">Optional</span> | `64` | Requests one object runs at once |
| `POOL_OVERFLOW_ATTEMPTS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `2` | Objects one query may try |
| `POOL_BUSY_HINT_MS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `2000` | How long a Worker skips a busy object |
| `POOL_BUSY_RATIO`<br><small>Variable</small> | <span class="need opt">Optional</span> | `0.85` | Load at which an object counts as busy |
| `POOL_MAX_CONNECTIONS`<br><small>Variable</small> | <span class="need opt">Optional</span> | unset (8 per object) | Connections per node this app may use: your Atlas tier's limit minus headroom. [How](#optional-elastic-connections) |
| `POOL_OBJECT_CONNECTIONS`<br><small>Variable</small> | <span class="need opt">Optional</span> | automatic | The most one object may open (its `maxPoolSize`). [How](#optional-elastic-connections) |
| `POOL_REPLICA_MEMBERS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `3` | Members in your replica set (Atlas: 3) |
| `DB_GLOBAL_BUDGET`<br><small>Variable</small> | <span class="need opt">Optional</span> | `coordinator: { budget }` (none) | Operations all pool objects may run at once. [How](#optional-global-budget) |

## Required

### `MONGODB_URI` — secret

The connection string of your MongoDB cluster. Store it as a
[secret](https://developers.cloudflare.com/workers/configuration/secrets/), never in
`wrangler.jsonc` or your code.

**Where to find it** (MongoDB Atlas):

1. Open [cloud.mongodb.com](https://cloud.mongodb.com) and select your project.
2. Under **Database**, select **Clusters**, then **Connect** on your cluster.
3. Choose **Drivers**, then **Node.js**. Copy the string that starts with `mongodb+srv://`.
4. Replace `<db_password>` with the password of a
   [database user](https://www.mongodb.com/docs/atlas/security-add-mongodb-users/).

Allow Cloudflare to reach the cluster in **Network Access**. Workers do not have fixed outbound
addresses, so most setups allow access from anywhere and rely on the user and password; see
[Atlas IP access lists](https://www.mongodb.com/docs/atlas/security/ip-access-list/).

**How to set it:**

```sh
npx wrangler secret put MONGODB_URI   # production: paste the string when asked
```

For `wrangler dev`, put it in a `.dev.vars` file next to `wrangler.jsonc` and keep that file out
of git ([local development secrets](https://developers.cloudflare.com/workers/configuration/secrets/#local-development-with-secrets)):

```sh
# .dev.vars
MONGODB_URI="mongodb+srv://user:password@cluster0.example.mongodb.net/?retryWrites=true&w=majority"
```

To use another name, pass `uriVar: 'MY_DB_URL'` to `defineMongoObject`, or pass the string in code
with `mongoEdge({ uri: env.MY_DB_URL })`. A connection string passed in code wins, and each
different string gets its own pool objects, so one Worker can talk to several clusters.

### `MONGO_POOL` — Durable Object binding

How your Worker reaches the pool objects, and how the pool objects reach `pool-0`, the object that
coordinates the pool. `class_name` must match the class you export.

```jsonc
"durable_objects": {
  "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }]
}
```

Under another name, tell the class which binding is its own:

```ts
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, binding: 'ORDERS_POOL' }) {}
```

A wrong name does not break queries: they keep working, and each object's `stats()` reports
`coordinator.degraded: true` with the binding it could not use. There is no second binding: the pool
coordinates itself. See [Pool coordination](architecture.md#pool-coordination) and
[Durable Object bindings](https://developers.cloudflare.com/durable-objects/get-started/#4-configure-durable-object-bindings).

### `nodejs_compat` — compatibility flag

The MongoDB driver uses Node.js APIs (`net`, `tls`, `crypto`).

```jsonc
"compatibility_flags": ["nodejs_compat"]
```

See [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/).

### Migration — `new_sqlite_classes`

Every Durable Object class needs a migration the first time you deploy it.

```jsonc
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool"] }]
```

`new_sqlite_classes` gives every object its own SQLite storage; `pool-0` keeps the leases of a global
budget there. A deployed migration must never be edited. Coming from 2.0 with a `MongoCoordinator`
class? It is no longer called. To remove it, delete its export and binding and add
`{ "tag": "<your next tag>", "deleted_classes": ["MongoCoordinator"] }`.

See [Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

## Recommended

### `POOL_LOCATION`

Where new pool objects are created. Every query travels from the object to your cluster, so put
them in the same region. An object keeps the location it was created in.

Set it to `auto` to let MEP measure: on the first request, one Worker places a probe object in each
of the 9 regions, each connects to your cluster and pings it three times, and the region with the
lowest round trip is stored in a small registry object for the whole deployment. That first request waits
about one to two seconds; every later one uses the answer.

**Where to find it:** your cluster's region in Atlas (the cluster card shows it, for example
`AWS / Frankfurt (eu-central-1)`). Map it to a
[location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint):

| Atlas region (examples) | `POOL_LOCATION` |
|---|---|
| N. Virginia `us-east-1`, Ohio `us-east-2`, Montreal | `enam` |
| Oregon `us-west-2`, N. California `us-west-1` | `wnam` |
| São Paulo `sa-east-1` | `sam` |
| Frankfurt `eu-central-1`, Ireland `eu-west-1`, London, Paris | `weur` |
| Stockholm `eu-north-1`, Warsaw | `eeur` |
| Mumbai `ap-south-1`, Singapore `ap-southeast-1`, Tokyo, Seoul | `apac` |
| Sydney `ap-southeast-2` | `oc` |
| Cape Town `af-south-1` | `afr` |
| Bahrain, UAE `me-central-1` | `me` |

## Optional: pool behaviour

All are read by `readPoolConfig(env)`. An invalid value falls back to its default and is listed in
`warnings`; it never throws. See [Configuration](configuration.md) for when to change each one.

| Variable | Default | Allowed | What it controls |
|---|---|---|---|
| `POOL_SIZE` | `4` | 1–64 | The most pool objects that may wake in each cell. A ceiling, not always-on servers. |
| `POOL_CELLS` | `1` | 1–64 | Cells of `POOL_SIZE` objects. Each cell has its own coordinator and an equal share of `POOL_MAX_CONNECTIONS`. Traffic fills cell 0 first, so a quiet app still wakes one object. |
| `POOL_IDLE_MS` | `60000` | 1000–900000 | Quiet time before an object closes its connection and can hibernate. |
| `POOL_MAX_INFLIGHT` | `64` | 1–4096 | Requests one object runs at once before refusing (the Worker then overflows). |
| `POOL_OVERFLOW_ATTEMPTS` | `2` | 1–64 | Objects one query may try. Capped at `POOL_SIZE`. |
| `POOL_BUSY_HINT_MS` | `2000` | 100–60000 | How long a Worker isolate skips an object that said it was busy. |
| `POOL_BUSY_RATIO` | `0.85` | 0.1–1 | Load at which an object counts as busy. |

## Optional: elastic connections

Set `POOL_MAX_CONNECTIONS` and each object's MongoDB connections grow and shrink with its load,
while the whole pool stays inside your cluster's connection limit. Without it, every object keeps
the default of up to 8 connections.

| Variable | Default | Where to find the value |
|---|---|---|
| `POOL_MAX_CONNECTIONS` | `0` (unset: up to 8 per object) | Connections **per node** this app may use. Start from your tier's limit (below), leave headroom for other apps, scripts, the Atlas UI and deploys, and set about 80% of what is left. |
| `POOL_RESERVE_CONNECTIONS` | automatic: 5% of `POOL_MAX_CONNECTIONS`, at least 4 | Connections per node the pool never leases, kept for everything else that connects to the same nodes (other apps, shells, monitoring, replication, Atlas). `pool-0` leases only `(POOL_MAX_CONNECTIONS − reserve) ÷ POOL_CELLS`. Set it to what your other clients actually hold at peak; `0` leases the whole budget. If the node still refuses a connection, the object holds at the sockets it has for 15 s instead of backing off. |
| `POOL_OBJECT_CONNECTIONS` | automatic: half of `POOL_MAX_CONNECTIONS` minus 2, between 8 and 100 | The most one object may ever open (the driver's `maxPoolSize`). Lower it to keep one object from taking a large share. |
| `POOL_SIZE` | `4` | Must match the pool size your Worker uses: `pool-0` keeps room for every object that may wake. |
| `POOL_CELLS` | `1` | Must match the Worker (pass `...readPoolConfig(env)` to `mongoEdge`); pool objects refuse a Worker with another cell count. Each cell gets `POOL_MAX_CONNECTIONS ÷ POOL_CELLS`, so make that at least what one cell's busy objects need. A change converges within one lease TTL (30 s), like any budget change. |
| `POOL_REPLICA_MEMBERS` | `3` | Members of your replica set. Used for the share an object may use before `pool-0` answers. |

Atlas limits connections per node, by tier ([Atlas limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/#connection-limits-and-cluster-tier)):

| Tier | Connections per node | Example `POOL_MAX_CONNECTIONS` (one app) |
|---|---|---|
| Free, Flex | 500 | `400` |
| M10 | 1,500 | `1200` |
| M20, M30 | 3,000 | `2400` |
| M40 | 6,000 | `4800` |
| M50 | 16,000 | `12800` |
| M60 | 32,000 | `25600` |

How it works:

- **Grow only when MongoDB is healthy.** An object starts at a small share (at most 8). Each second
  in which calls waited for a connection and MongoDB's p90 latency stayed near its best, the limit
  grows by half (8, 12, 18, 27, …). When latency rises or MongoDB refuses work, it drops by 30% at
  once and does not grow again for 5 s. When it uses less than half for a second, it shrinks by a
  quarter, never below its starting share.
- **Leases from `pool-0`.** Every heartbeat (at most one per second) asks `pool-0` for the
  connections the object wants. `pool-0` counts each awake object as the most of its lease, the
  sockets the driver really has open (from its `connectionCreated` and `connectionClosed` events),
  and its starting share, plus 2 monitoring sockets each. It keeps a starting share free for every
  object that is asleep. It grants only from what is left, and shares the budget fairly when
  objects want more than there is.
- **Sockets follow the limit.** The driver opens sockets only when needed, at most 2 at a time,
  and closes a socket after it has been idle for 20 s. Sockets above a smaller lease still count
  until they close.
- **Fails safe.** If an object cannot reach `pool-0`, it keeps its lease until the lease would have
  expired (30 s), then drops back to its starting share, which `pool-0` keeps free for it. A
  restarted `pool-0` counts every stored lease for one more lease period.

Watch it in `stats()`: `clusters[0].connections` shows `{ open, limit, wanted, elastic }`, and on
`pool-0`, `pool.unit` is `'connections'`.

Without coordination (`coordinator: false`), MEP splits the budget statically instead:
`maxPoolSize = ⌊POOL_MAX_CONNECTIONS ÷ (2 × (POOL_SIZE + 1))⌋ − 2 × POOL_REPLICA_MEMBERS`, as
[`planConnections`](algorithms.md#global-budget-and-lower-level-coordination) computes.

## Optional: global budget

| Variable | Default | What it controls |
|---|---|---|
| `DB_GLOBAL_BUDGET` | `defineMongoObject({ coordinator: { budget } })` (none) | Operations every pool object together may run at once. `pool-0` splits it as leases; each object's gate is capped at its lease. Set it to your cluster's comfortable concurrency, for example a third of its connection limit. Unset: no budget. `POOL_MAX_CONNECTIONS` takes precedence and counts connections instead. |

## Using another prefix

To run two pools with different settings in one Worker, give each its own prefix (and each class
its own `binding`, as above):

```ts
mongoEdge({ pool: env.ORDERS_POOL, uri: env.ORDERS_URI, ...readPoolConfig(env, { prefix: 'ORDERS_POOL_' }) });
```

## A complete `wrangler.jsonc`

```jsonc
{
  "name": "my-api",
  "main": "src/index.ts",
  "compatibility_date": "2025-11-01",
  "compatibility_flags": ["nodejs_compat"],
  "durable_objects": {
    "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool"] }],
  "vars": {
    "POOL_LOCATION": "weur",
    "POOL_SIZE": "4",
    "POOL_MAX_CONNECTIONS": "1200"
  }
  // Secret (not here): npx wrangler secret put MONGODB_URI
}
```

Variables in `vars` are plain text and visible in the dashboard; see
[environment variables](https://developers.cloudflare.com/workers/configuration/environment-variables/).
Run `npx wrangler types` to generate an `Env` type that includes all of them.

## Related

- [Get started](get-started.md)
- [Configuration](configuration.md)
- [Database client](database-client.md)

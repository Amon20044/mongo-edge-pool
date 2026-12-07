---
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
| `MONGO_POOL`<br><small>Durable Object binding</small> | <span class="need req">Required</span> | none | Name it yourself in `wrangler.jsonc`. [How](#mongo-pool-durable-object-binding) |
| `MONGO_COORDINATOR`<br><small>Durable Object binding</small> | <span class="need req">Required</span> | none | This exact name, in `wrangler.jsonc`. [How](#mongo-coordinator-durable-object-binding) |
| `nodejs_compat`<br><small>Compatibility flag</small> | <span class="need req">Required</span> | none | Add it in `wrangler.jsonc`. [How](#nodejs-compat-compatibility-flag) |
| `new_sqlite_classes`<br><small>Migration</small> | <span class="need req">Required</span> | none | Add it in `wrangler.jsonc`. [How](#migration-new-sqlite-classes) |
| `POOL_LOCATION`<br><small>Variable</small> | <span class="need rec">Recommended</span> | Cloudflare decides | Your Atlas cluster's region, or `auto`. [Map it](#pool-location) |
| `POOL_SIZE`<br><small>Variable</small> | <span class="need opt">Optional</span> | `4` | Your peak traffic. [Sizing and cost](sizing-and-cost.md) |
| `POOL_IDLE_MS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `60000` | How long to keep a connection after the last query |
| `POOL_MAX_INFLIGHT`<br><small>Variable</small> | <span class="need opt">Optional</span> | `64` | Requests one object runs at once |
| `POOL_OVERFLOW_ATTEMPTS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `2` | Objects one query may try |
| `POOL_BUSY_HINT_MS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `2000` | How long a Worker skips a busy object |
| `POOL_BUSY_RATIO`<br><small>Variable</small> | <span class="need opt">Optional</span> | `0.85` | Load at which an object counts as busy |
| `POOL_MAX_CONNECTIONS`<br><small>Variable</small> | <span class="need opt">Optional</span> | unset (8 per object) | Your Atlas tier's limit, minus other apps. [Atlas limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/) |
| `POOL_REPLICA_MEMBERS`<br><small>Variable</small> | <span class="need opt">Optional</span> | `3` | Members in your replica set (Atlas: 3) |
| `DB_GLOBAL_BUDGET`<br><small>Variable</small> | <span class="need opt">Optional</span> | the coordinator's `budget` (none) | Operations all pool objects may run at once. [How](#optional-global-budget) |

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

How your Worker reaches the pool objects. The binding name is yours to choose; `class_name` must
match the class you export.

```jsonc
"durable_objects": {
  "bindings": [{ "name": "MONGO_POOL", "class_name": "MongoPool" }]
}
```

See [Durable Object bindings](https://developers.cloudflare.com/durable-objects/get-started/#4-configure-durable-object-bindings).

### `MONGO_COORDINATOR` — Durable Object binding

The pool's coordinator: every pool object reports its load to it, about once a second while it has
traffic, and gets back the other objects' load and, with a budget, a lease. Export the class and bind
it under this name (or pass `coordinator: 'OTHER_NAME'` to `defineMongoObject`):

```ts
import { defineMongoCoordinator } from 'mongo-edge-pool/db';
export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}
```

```jsonc
"durable_objects": {
  "bindings": [
    { "name": "MONGO_POOL", "class_name": "MongoPool" },
    { "name": "MONGO_COORDINATOR", "class_name": "MongoCoordinator" }
  ]
}
```

Without it, every query fails with `MongoEdgeConfigError` naming the missing binding, so you find out
on the first request after a deploy. It costs nothing while the pool is idle: it gets no
heartbeats and leaves memory. See [The coordinator](architecture.md#the-coordinator).

### `nodejs_compat` — compatibility flag

The MongoDB driver uses Node.js APIs (`net`, `tls`, `crypto`).

```jsonc
"compatibility_flags": ["nodejs_compat"]
```

See [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/).

### Migration — `new_sqlite_classes`

Every Durable Object class needs a migration the first time you deploy it.

```jsonc
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool", "MongoCoordinator"] }]
```

Upgrading a Worker that already has `MongoPool`? Keep `v1` unchanged and add
`{ "tag": "v2", "new_sqlite_classes": ["MongoCoordinator"] }`. A deployed migration must never be
edited.

See [Durable Object migrations](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

## Recommended

### `POOL_LOCATION`

Where new pool objects are created. Every query travels from the object to your cluster, so put
them in the same region. An object keeps the location it was created in.

Set it to `auto` to let MEP measure: on the first request, one Worker places a probe object in each
of the 9 regions, each connects to your cluster and pings it three times, and the region with the
lowest round trip is stored in the coordinator for the whole deployment. That first request waits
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
| `POOL_SIZE` | `4` | 1–64 | The most pool objects that may wake. A ceiling, not always-on servers. |
| `POOL_IDLE_MS` | `60000` | 1000–900000 | Quiet time before an object closes its connection and can hibernate. |
| `POOL_MAX_INFLIGHT` | `64` | 1–4096 | Requests one object runs at once before refusing (the Worker then overflows). |
| `POOL_OVERFLOW_ATTEMPTS` | `2` | 1–64 | Objects one query may try. Capped at `POOL_SIZE`. |
| `POOL_BUSY_HINT_MS` | `2000` | 100–60000 | How long a Worker isolate skips an object that said it was busy. |
| `POOL_BUSY_RATIO` | `0.85` | 0.1–1 | Load at which an object counts as busy. |

## Optional: connection budget

Set these to size each object's MongoDB connection pool from your cluster's limit instead of the
default of 8 connections per object.

| Variable | Default | Where to find the value |
|---|---|---|
| `POOL_MAX_CONNECTIONS` | `0` (unset: `maxPoolSize` 8) | Your Atlas tier's connection limit ([Atlas limits](https://www.mongodb.com/docs/atlas/reference/atlas-limits/), for example 1,500 on M10), minus what other apps and scripts use. |
| `POOL_REPLICA_MEMBERS` | `3` | Members of your replica set. Atlas clusters have 3 unless you added more. The driver opens 2 monitoring connections to each. |

MEP then sets `maxPoolSize = ⌊POOL_MAX_CONNECTIONS ÷ (2 × (POOL_SIZE + 1))⌋ − 2 × POOL_REPLICA_MEMBERS`,
counting one named object and a second copy of the pool during a deploy. See
[`planConnections`](algorithms.md#global-coordination-optional).

## Optional: global budget

| Variable | Default | What it controls |
|---|---|---|
| `DB_GLOBAL_BUDGET` | the `budget` passed to `defineMongoCoordinator` (none) | Operations every pool object together may run at once. The coordinator splits it as leases; each object's gate is capped at its lease. Set it to your cluster's comfortable concurrency, for example a third of its connection limit. Unset: no budget. |

## Using another prefix

To run two pools with different settings in one Worker, give each its own prefix:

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
    "bindings": [
      { "name": "MONGO_POOL", "class_name": "MongoPool" },
      { "name": "MONGO_COORDINATOR", "class_name": "MongoCoordinator" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MongoPool", "MongoCoordinator"] }],
  "vars": {
    "POOL_LOCATION": "weur",
    "POOL_SIZE": "4",
    "POOL_MAX_CONNECTIONS": "600"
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

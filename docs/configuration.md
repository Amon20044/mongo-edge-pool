---
title: "Configuration: every MEP option and its default"
navTitle: Configuration
description: Every MEP setting with its battle-tested default and allowed range. POOL_SIZE, idle close, requests in flight, overflow and MongoDB client options can all be changed to fit your traffic.
---

# Configuration

MEP ships with battle-tested defaults, so a new pool works well without any settings. They are a
starting point, not limits: every value on this page can be changed to fit your traffic, your
cluster and your budget.

> [!TIP]
> Looking for what to set and where to find each value? See
> [Environment variables](environment.md): required and optional, with links.

> [!NOTE]
> **Defaults, not limits.** Numbers you see elsewhere on this site, such as 8 connections per
> object, 64 requests at once and a 60-second idle close, are these defaults. Change them with a
> Worker variable or an option, as shown below.

## Pool settings

`readPoolConfig(env)` reads these Worker variables. Each one is optional. A missing or invalid value
falls back to its default and is listed in the result's `warnings`; it never throws, so a typo cannot
take your Worker down.

| Variable | Default | Allowed | What it controls |
|---|---|---|---|
| `POOL_SIZE` | `4` | 1 to 64 | The most objects that can wake in each cell. It's a ceiling, not a number of always-on servers. |
| `POOL_CELLS` | `1` | 1 to 64 | Cells of `POOL_SIZE` objects. Each cell coordinates itself and gets an equal share of `POOL_MAX_CONNECTIONS`. Traffic fills cell 0 first. Use more than one cell only past what 64 objects serve (about 64,000 requests a second). |
| `POOL_MAX_CONNECTIONS` | `0` (no budget) | 0 to 1,000,000 | Connections per MongoDB node the whole pool may use, shared as leases by `pool-0`. See [Environment](environment.md#optional-elastic-connections). |
| `POOL_RESERVE_CONNECTIONS` | 5% of the budget, at least 4 | 0 to 1,000,000 | Connections per node never leased, kept for other clients of the same nodes. |
| `POOL_IDLE_MS` | `60000` | 1,000 to 900,000 | Quiet time before an object closes its MongoDB client and can hibernate. |
| `POOL_MAX_INFLIGHT` | `64` | 1 to 4,096 | Requests one object runs at once before it refuses the next with `503`. |
| `POOL_OVERFLOW_ATTEMPTS` | `2` | 1 to 64 | Objects one request tries before the caller gets `503`. Capped at `POOL_SIZE`. |
| `POOL_BUSY_HINT_MS` | `2000` | 100 to 60,000 | How long a Worker isolate skips an object that said it was busy. |
| `POOL_BUSY_RATIO` | `0.85` | 0.1 to 1 | The load at which an object counts as busy. |
| `POOL_LOCATION` | none | a location hint | Where new objects are created, for example `weur` or `apac`. |

Set them in your Wrangler configuration:

```jsonc
{
  "vars": {
    "POOL_SIZE": "8",
    "POOL_IDLE_MS": "120000",
    "POOL_MAX_INFLIGHT": "96",
    "POOL_LOCATION": "apac"
  }
}
```

To use another prefix, or to change a default in code, pass options:

```js
const config = readPoolConfig(env, { prefix: 'ORDERS_POOL_', defaults: { size: 8 } });
```

## MongoDB client settings

`edgeClientOptions(overrides)` returns `MongoClient` options sized for a Durable Object. Pass any
`MongoClient` option to override them:

```js
new MongoClient(env.MONGODB_URI, edgeClientOptions({ maxPoolSize: 16, appName: 'orders-api' }));
```

| Option | Default | Why |
|---|---|---|
| `maxPoolSize` | `8` | Operation sockets per object. Objects × `maxPoolSize` is your connection budget. |
| `minPoolSize` | `0` | No idle sockets are held, because they would keep the object awake and billed. |
| `maxIdleTimeMS` | `20000` | An unused socket closes after 20 seconds. |
| `maxConnecting` | `2` | At most two sockets open at once, so an object waking under load does not flood the cluster. |
| `waitQueueTimeoutMS` | `5000` | A request that cannot get a socket fails fast instead of piling up. |
| `serverSelectionTimeoutMS` | `8000` | How long to look for a suitable server. |
| `connectTimeoutMS` | `10000` | How long one connection attempt may take. |
| `socketTimeoutMS` | `30000` | How long a socket may wait for a reply. |
| `retryWrites`, `retryReads` | `true` | The driver retries once after a network error. |
| `appName` | `mongo-edge-pool` | Shows up in Atlas metrics and server logs. |

## Pool host settings

`createPoolHost` takes the pool settings from `readPoolConfig`, plus:

| Option | Default | What it controls |
|---|---|---|
| `idleMs` | `60000` | The same as `POOL_IDLE_MS`. The close timer adds up to 20% jitter, so objects that woke together close apart. |
| `maxInFlight` | `64` | The same as `POOL_MAX_INFLIGHT`. |
| `timing` | `true` | Adds `Server-Timing` entries to responses. |
| `busyBody` | a JSON error | The body of the `503` a full object returns, built from `{ active, limit, request }`. |
| `onEvent` | none | Called with `{ type: 'closed' }` after an idle close, and `{ type: 'close-failed', error }` if closing fails. |

## Routing, waiting and coordination

These are options in code, not variables. Their defaults are the ones the tests and the workerd
load runs use.

| Option | Where | Default | What it controls |
|---|---|---|---|
| `rampRatio` | `mongoEdge` | `0.6` | Load at which calls start spilling to the next object. `1` turns the ramp off. |
| `busyRatio` | `mongoEdge` (`POOL_BUSY_RATIO`) | `0.85` | Load at which an object counts as busy and goes last. |
| `waitWhenFull` | `mongoEdge` | `true` | When every object is full, wait in one object's queue instead of failing. |
| `timeoutMs` | `mongoEdge` | `10000` | The deadline of every call, including any wait. |
| `waitQueue` | `defineMongoObject` | `8` | How many times its in-flight limit an object may queue for waiting calls. `0` refuses instead. |
| `beatMs` | `defineMongoObject` | `1000` | Least time between two heartbeats of one object to `pool-0`. |
| `coordinator` | `defineMongoObject` | on | Pool coordination by `pool-0`. `{ budget, leaseTtlMs, maxPerObject, freshMs }` tunes it; `false` turns it off. |
| `coordinator.budget` | `defineMongoObject` (`DB_GLOBAL_BUDGET`) | none | Operations every pool object together may run at once, granted by `pool-0` as leases. |
| `coordinator.leaseTtlMs`, `coordinator.freshMs` | `defineMongoObject` | `30000`, `5000` | How long a lease lasts without a heartbeat; how old a heartbeat may be to be shared. |
| `binding` | `defineMongoObject` | `'MONGO_POOL'` | The class's own binding, which objects use to reach `pool-0`. |

## When to change the defaults

| You see | Change |
|---|---|
| `overflow` on many responses | Raise `POOL_MAX_INFLIGHT`, or `POOL_SIZE` if objects are near their CPU limit. |
| `503` responses at peak | Raise `POOL_SIZE` or `POOL_OVERFLOW_ATTEMPTS`. |
| Slow first requests after quiet periods | Raise `POOL_IDLE_MS` so objects stay connected longer. This costs more duration. |
| A connection limit warning in Atlas | Lower `maxPoolSize` or `POOL_SIZE`. See [Sizing and cost](sizing-and-cost.md). |
| High latency on every query | Set `POOL_LOCATION` to the hint nearest your cluster. |

## Related

- [Sizing and cost](sizing-and-cost.md)
- [Operations](operations.md)
- [Admission control](admission.md)

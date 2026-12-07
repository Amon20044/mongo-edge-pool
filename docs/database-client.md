---
navTitle: Database client
description: The mongo-edge-pool/db API. Create one db from your Durable Object binding and connection string, query it like the MongoDB driver, and let the pool handle routing, batching, hedging and backpressure.
---

# Database client

`mongo-edge-pool/db` gives your Worker a `db` shaped like the MongoDB driver's. Queries run in a pool
of Durable Objects that hold warm connections. You set it up once, in two places, and everything it
needs is passed in: no hidden globals, nothing to mock in tests.

```ts
// Durable Object side: export the pool object
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient }) {}

// Worker side: create the db, then query it
const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI }).db('shop');
const item = await db.collection<Item>('items').findOne({ sku: 'pen' });
```

## How a query travels

```txt
Worker isolate                                   Pool object (Durable Object)              MongoDB
──────────────                                   ────────────────────────────              ───────
db.collection('items').findOne(filter)
  encode args (Extended JSON)
  order objects: pool-0 first, busy ones last
  RPC execute(request, budget) ───────────────►  full? → busy reply (nothing ran)
                                                 identical read in flight? → share it
                                                 _id lookups in the window? → one $in query
                                                 gate: lane, adaptive limit, CoDel
                                                 driver call ───────────────────────────►  query
  ◄─────────────────────────────────── reply + load (active, limit, queue delay)
  busy? → next object (within the retry budget)
  slow read? → hedge to another object (within 5%)
  decode result
```

Arguments and results cross as relaxed Extended JSON, so `ObjectId`, `Date`, `Decimal128`, `Long`
and `Binary` values arrive as the same types.

> [!TIP]
> Pass the driver's own BSON on both sides, `bson: BSON` with `import { BSON } from 'mongodb'`, and
> every value is an instance of the driver's classes, so `value instanceof ObjectId` holds. Inside a
> Workers bundle MEP and the driver usually share one `bson` already; in Node.js (tests, scripts)
> they load separate builds of it, and this option makes them agree.

## The two sides

### `defineMongoObject(options)` — the Durable Object

Returns a Durable Object class. Extend it with a class of your own, export it from your Worker, and
bind it in your Wrangler config:

```ts
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, batch: { windowMs: 2 } }) {
  // Optional: your own RPC methods, with this.env and the same pool behind them.
}
```

The class keeps `DurableObject`'s type, so `DurableObjectNamespace<MongoPool>` and `wrangler types`
work.

| Option | Default | What it does |
|---|---|---|
| `base` | required | `DurableObject` from `cloudflare:workers`. Cloudflare allows RPC only on classes that extend it. |
| `MongoClient` | required | `MongoClient` from `mongodb`, or any compatible class. MEP never imports a driver. |
| `uriVar` | `'MONGODB_URI'` | The variable read when a request carries no connection string. |
| `clientOptions` | `{}` | Extra `MongoClient` options, merged over [`edgeClientOptions()`](configuration.md#mongodb-client-settings). |
| `lanes` | admin, user, batch, background | Admission lanes, most important first. See [Admission control](admission.md). |
| `targetDelayMs` | `10` | Refuse new work while a standing queue longer than this exists, so the Worker sends it elsewhere. `null` turns it off. |
| `maxDocuments` | `10000` | The most documents a `find` or `aggregate` may return. |
| `consolidate` | `true` | Identical reads in flight at the same time share one execution. |
| `batch` | off | Micro-batching: `{ windowMs: 2, maxSize: 100, findById: true, inserts: false }`. |
| `bson` | none | The driver's `BSON` (`import { BSON } from 'mongodb'`), so values use the driver's own classes. |
| `codec` | Extended JSON | How arguments and results are encoded. Must match the client's. |

The pool size, idle close and in-flight limit come from the object's environment through
[`readPoolConfig`](configuration.md). Set `POOL_MAX_CONNECTIONS` to derive `maxPoolSize` from a
cluster-wide connection budget.

### `mongoEdge(options)` — the Worker client

Cheap to call per request: routing state lives once per isolate and binding.

| Option | Default | What it does |
|---|---|---|
| `pool` | required | The binding, for example `env.MONGO_POOL`. |
| `uri` | none | The connection string. Each distinct string gets its own objects. Without it, objects read `uriVar`. |
| `size`, `maxAttempts`, `location`, `busyRatio`, `hintTtlMs` | 4, 2, none, 0.85, 2000 | Pool shape and routing. Spread `...readPoolConfig(env)` to read them from variables. |
| `timeoutMs` | `10000` | Time budget per query. The remaining budget travels with the query, so objects never start work you will not wait for. |
| `lane` | `'user'` | Admission lane for this client's queries. Create a second client with `lane: 'admin'` for admin routes. |
| `hedge` | on | Hedged reads: `{ quantile: 0.95, minMs: 20, ratio: 0.05, warmupSamples: 50 }`, or `false`. |
| `retryBudget` | 10% + 10/s | Caps overflow retries so a saturated pool cannot multiply its own load. |
| `waitUntil` | none | Pass `ctx.waitUntil` so warm-ups of the next object outlive the response. |
| `consolidate` | `true` | Ask objects to share identical concurrent reads. |
| `bson` | none | The driver's `BSON`, so results are the driver's classes (see below). |

## Collection methods

`db.collection<T>(name)` returns these methods. `T` is your document type; results are typed with it.

| Method | Resolves to | Notes |
|---|---|---|
| `findOne(filter, options)` | `T \| null` | Batched with other `_id` lookups when `batch` is on. |
| `find(filter, options)` | `T[]` | An array, not a cursor. Pass `limit`, `sort`, `skip`, `projection`. |
| `aggregate(pipeline, options)` | `R[]` | An array. A pipeline with `$out` or `$merge` counts as a write. |
| `countDocuments`, `estimatedDocumentCount`, `distinct` | as the driver | |
| `insertOne`, `insertMany` | insert results | `insertOne` calls coalesce into one `insertMany` when `batch.inserts` is on. |
| `updateOne`, `updateMany`, `replaceOne` | update results | |
| `deleteOne`, `deleteMany` | delete results | |
| `findOneAndUpdate`, `findOneAndReplace`, `findOneAndDelete` | `T \| null` | |
| `bulkWrite(operations, options)` | the driver's result | |

Reads are shared and hedged; writes never are. A write is sent to another object only when the first
one refused it before running anything, so a write never runs twice.

## Batches and transactions

Run several calls in one round trip, in order, optionally in one transaction:

```ts
const [order, stock] = await db.batch(
  [db.call('orders', 'insertOne', { sku: 'pen', qty: 1 }), db.call('stock', 'updateOne', { _id: 'pen' }, { $inc: { qty: -1 } })],
  { transaction: true }
);
```

A batch stops at the first error. With `transaction: true` it runs inside `session.withTransaction()`,
which needs a replica set (every Atlas cluster is one).

## Errors

Every error is a `MongoEdgeError`, so one `instanceof` catches them all.

| Error | When | What to do |
|---|---|---|
| `MongoEdgeBusyError` | Every object tried was full and refused before running anything. | Answer `503` with `Retry-After: ceil(retryAfterMs / 1000)`. Nothing ran. |
| `MongoEdgeTimeoutError` | No answer within `timeoutMs`. | A write may or may not have run; make writes idempotent where it matters. |
| `MongoEdgeError` | The database or the driver failed, for example a duplicate key. | Read `code` (11000), `codeName`, `errorLabels` and `details` (keyValue, writeErrors). |

## Observe the pool

The pool object answers `GET /stats` with, per cluster: active work, the in-flight limit,
`maxPoolSize`, connection opens and closes, the gate's lanes and queue delay, how many reads were
shared, and batch sizes. On the Worker side, `edge.stats()` returns this isolate's p50 and p95
latency.

## Cloudflare features MEP uses

| Cloudflare feature | How MEP uses it |
|---|---|
| [Durable Objects](https://developers.cloudflare.com/durable-objects/) | Each pool object holds one warm `MongoClient` per cluster, shared by every query it serves. |
| [Workers RPC](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/) | The client calls `execute()` on the object's stub directly: no HTTP parsing, no URL routing. Requires `extends DurableObject`. |
| [Location hints](https://developers.cloudflare.com/durable-objects/reference/data-location/) | `POOL_LOCATION` places new objects near your cluster. An object keeps its location. |
| [Hibernation and billing](https://developers.cloudflare.com/durable-objects/platform/pricing/) | Objects close their connection after `POOL_IDLE_MS` so they can leave memory and stop billing duration. |
| [`ctx.waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) | Warm-ups of the next object keep running after your response is sent. |
| [`wrangler types`](https://developers.cloudflare.com/workers/wrangler/commands/#types) | Generates your `Env`; MEP's types describe bindings by shape, so they work with it and with `@cloudflare/workers-types`. |
| `nodejs_compat` | Lets the MongoDB driver run in the object. |

## Limits

- `find` and `aggregate` return at most `maxDocuments` documents. Paginate with `limit` and `skip`, or
  with a range on an indexed field.
- Change streams and tailable cursors are not supported: they need a connection that stays open for
  the stream, which is the opposite of what a hibernating pool does. Use a server or a
  [container](https://developers.cloudflare.com/containers/) for them.
- Multi-step logic that reads, decides, then writes inside one transaction needs your own Durable
  Object with [`createPoolHost`](frameworks.md). `db.batch` covers a fixed list of writes.
- One Durable Object handles about 1,000 requests a second at most; raise `POOL_SIZE` for more.

## Related

- [Get started](get-started.md)
- [Configuration](configuration.md)
- [Algorithms](algorithms.md)
- [Architecture](architecture.md)

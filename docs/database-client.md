---
navTitle: Database client
description: The mongo-edge-pool/db API. Create one db from your Durable Object binding and connection string, and use every driver method, cursors, interactive transactions and idempotency keys, while the pool handles routing, waiting and backpressure.
---

# Database client

`mongo-edge-pool/db` gives your Worker a `db` shaped like the MongoDB driver's. Queries run in a pool
of Durable Objects that hold warm connections. You set it up once, in two places, and everything it
needs is passed in: no hidden globals, nothing to mock in tests.

```ts
// Durable Object side: the pool and its coordinator
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON }) {}
export class MongoCoordinator extends defineMongoCoordinator({ base: DurableObject }) {}

// Worker side: create the db, then query it
const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON }).db('shop');
const item = await db.collection<Item>('items').findOne({ sku: 'pen' });
```

## How a query travels

```txt
Worker isolate                              Pool object (Durable Object)            MongoDB
──────────────                              ────────────────────────────            ───────
db.collection('items').find(f).limit(20)
  encode args and the cursor chain
  order objects (fill → ramp → round robin)
  RPC execute(request, budget) ──────────►  full? → busy reply (nothing ran)
                                            identical read in flight? → share it
                                            gate: lane, adaptive limit, CoDel
                                            driver call ─────────────────────────►  query
  ◄──────────────────────────── reply + load (its own, and its peers' from the coordinator)
  busy? → next object; every object full? → wait in one object's queue, round robin
  slow read? → hedge to another object (within 5%)
  decode result
                                            later, off the request path:
                                            heartbeat ──► coordinator: peers, lease
```

Arguments and results cross as relaxed Extended JSON by default, so `ObjectId`, `Date`,
`Decimal128`, `Long` and `Binary` values arrive as the same types. For large or binary-heavy
documents, use BSON bytes instead (see [Encoding](#encoding)).

> [!TIP]
> Pass the driver's own BSON on both sides, `bson: BSON` with `import { BSON } from 'mongodb'`, and
> every value is an instance of the driver's classes, so `value instanceof ObjectId` holds. Inside a
> Workers bundle MEP and the driver usually share one `bson` already; in Node.js (tests, scripts)
> they load separate builds of it, and this option makes them agree.

## Collections

`db.collection<T>(name)` has every method of the driver's collection. The common ones are typed
with your document type `T`:

| Method | Resolves to | Notes |
|---|---|---|
| `findOne(filter, options)` | `T \| null` | Batched with other `_id` lookups when `batch` is on. |
| `find(filter, options)` | a cursor | See [Cursors](#cursors). |
| `aggregate(pipeline, options)` | a cursor | A pipeline with `$out` or `$merge` counts as a write. |
| `countDocuments`, `estimatedDocumentCount`, `distinct` | as the driver | |
| `insertOne`, `insertMany` | insert results | `insertOne` calls coalesce into one `insertMany` when `batch.inserts` is on. |
| `updateOne`, `updateMany`, `replaceOne` | update results | |
| `deleteOne`, `deleteMany` | delete results | |
| `findOneAndUpdate`, `findOneAndReplace`, `findOneAndDelete` | `T \| null` | |
| `bulkWrite(operations, options)` | the driver's result | |
| `createIndex`, `createIndexes`, `dropIndex`, `dropIndexes`, `indexes`, `indexExists`, `listIndexes` | as the driver | `listIndexes` is a cursor. |
| `createSearchIndex`, `dropSearchIndex`, `listSearchIndexes` | as the driver | Atlas Search. |
| `rename(newName)` | `{ name }` | A collection handle cannot cross the network, so you get its name. |
| `drop`, `options` | as the driver | |

Any other driver method runs by name:

```ts
await db.collection('items').run('isCapped');          // TypeScript and JavaScript
await db.collection('items').isCapped();               // JavaScript: any method name passes through
```

Reads are shared and hedged; writes never are. A method MEP does not know as a read counts as a
write, which is the safe default. A write is sent to another object only when the first one
refused it before running anything, so a write never runs twice.

`watch` (change streams) is refused with a clear error: a stream needs a connection that stays open,
which is the opposite of what a hibernating pool does. Use a server or a
[container](https://developers.cloudflare.com/containers/) for it.

## The database

`db` has the driver's database methods too:

```ts
await db.command({ ping: 1 });
await db.command({ collStats: 'items' });
const names = (await db.listCollections({}, { nameOnly: true })).map((c) => c.name);
await db.createCollection('logs', { capped: true, size: 1 << 20 });
await db.dropCollection('logs');
await db.run('renameCollection', 'a', 'b');            // any other method by name
```

## Cursors

`find`, `aggregate`, `listIndexes` and `listCollections` return a cursor. Chain the driver's cursor
methods, then use it one of three ways:

```ts
const cursor = db.collection<Item>('items').find({ inStock: true }).sort({ price: 1 }).skip(40).limit(20).project({ name: 1, price: 1 });

const page = await cursor;                 // 1. await it: an array, in one round trip
const same = await cursor.toArray();       //    (the same)
const first = await cursor.next();         // 2. one at a time, like the driver: next(), hasNext(), close()

for await (const doc of db.collection('logs').find({ day })) {   // 3. stream it in pages
  await handle(doc);
}
```

| | One round trip (`await`, `toArray`) | Streaming (`for await`) |
|---|---|---|
| Round trips | 1 | 1 to open (with the first page), then 1 per page |
| Size limit | `maxDocuments` (default 10,000) | none: one page in memory at a time |
| Where the cursor lives | nowhere: the object reads it fully | in the object that opened it, closed after `cursorIdleMs` idle (default 30 s) |
| Page size | — | `.batchSize(n)` or the client's `batchSize` (default 100) |

Breaking out of a `for await` loop, or `close()`, closes the server cursor at once. If you read with `next()` and stop early, call `close()`, as with the driver; otherwise the object closes the cursor after `cursorIdleMs`.

**If the object holding a stream restarts** (a deploy, an eviction) or a page times out, a stream
sorted by `_id` alone (`.sort({ _id: 1 })` or `-1`) reopens after the last `_id` it delivered, on
any object, with `skip` dropped and `limit` reduced: nothing is lost or repeated. Any other stream
fails with `MongoEdgeCursorLost` (with `details.delivered`), because MongoDB cannot continue an
arbitrary order exactly. Sort long streams by `_id` when you can. Chain methods available:
`sort`, `limit`, `skip`, `project`, `hint`, `collation`, `comment`, `maxTimeMS`, `batchSize`,
`allowDiskUse`, `min`, `max`, and any other by name with `.apply('returnKey', true)`.
`.map(fn)` runs in your Worker, because a function cannot travel to the object.

## Interactive transactions

Read, decide, then write, all or nothing:

```ts
const moved = await db.transaction(async (tx) => {
  const accounts = tx.collection<Account>('accounts');
  const from = await accounts.findOne({ _id: 'alice' });
  if (!from || from.balance < 30) throw new Error('insufficient funds');   // aborts: nothing applied
  await accounts.updateOne({ _id: 'alice' }, { $inc: { balance: -30 } });
  await accounts.updateOne({ _id: 'bob' }, { $inc: { balance: 30 } });
  return 30;
});
```

- The transaction is pinned to the pool object that began it, where its session lives. Round
  trips: one to begin, one per call, one to commit.
- A `TransientTransactionError` (for example a write conflict with another transaction) aborts and
  reruns your callback, up to `maxRetries` (default 3) with a short backoff. Keep the callback free
  of side effects other than the database, because it may run more than once.
- An `UnknownTransactionCommitResult` retries the commit itself, which is safe.
- If your Worker stops before committing, the object aborts the transaction after
  `transactionIdleMs` (default 30 s), so locks are never held for long.
- Options: `db.transaction(fn, { maxRetries: 5, options: { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } } })`.

Transactions need a replica set. Every Atlas cluster is one.

## Deadlines

Every call has a deadline (`timeoutMs`, default 10 s). It travels with the call: the object does not
start work the caller will no longer wait for, and reads (`find`, `findOne`, `aggregate`, counts,
`distinct`, `findOneAnd*`) get `maxTimeMS` set to the time left, so MongoDB stops them too. Your own
`maxTimeMS` is kept when it is lower. Writes are never cut short: a write that times out may still
apply, which is what idempotency keys are for.

## Idempotency keys

A write that times out may or may not have run. Give it a key and it runs at most once:

```ts
await db.collection('orders').insertOne(order, { idempotencyKey: `order-${requestId}` });
```

The object stores the key and the encoded result in the same transaction as the write
(collection `mep_idempotency`, kept for `idempotencyTtlSec`, default one day, by a TTL index). A
retry with the same key, even twenty at the same moment, returns the first result without writing
again. Keys work on single calls, in `db.batch` (with or without `transaction: true`) and inside
`db.transaction`, where the key is checked and stored in the same transaction. A write with a key
is never hedged or shared.

## Batches

Several fixed calls in one round trip, in order, optionally in one transaction:

```ts
const [order, stock] = await db.batch(
  [db.call('orders', 'insertOne', { sku: 'pen', qty: 1 }), db.call('stock', 'updateOne', { _id: 'pen' }, { $inc: { qty: -1 } })],
  { transaction: true }
);
```

A batch stops at the first error. Use a batch when the writes are known up front (one round trip);
use `db.transaction` when a write depends on what you read.

## Under load

Every reply carries the object's load, and the coordinator adds the other objects' load. The client
uses both to pick an object for the next call, in three regimes:

| Pool state | What the client does |
|---|---|
| Light (pool-0 under 60% of its in-flight limit) | Everything goes to pool-0: one warm connection serves it all. |
| Medium (pool-0 between 60% and 85%) | A growing share goes to the next object, spread evenly, so load moves before anything is full. |
| Heavy (every object at 60% or more) | Smooth weighted round robin over every object, weighted by free capacity. |
| Full (every object refuses) | The call waits in one object's bounded queue, objects taken in round robin, until its deadline. |

A full object refuses at once (nothing ran), so the call moves on in microseconds. Only when every
object tried is full does it wait, and the object bounds that queue (`waitQueue`, default 8 times
its in-flight limit) and every wait (the call's deadline). Set `waitWhenFull: false` to fail at once
with `MongoEdgeBusyError` instead. See [Algorithms](algorithms.md#routing-between-pool-objects).

## Priority lanes

Every call runs in a lane, set per client with `lane` (default `'user'`). Create one client per kind
of traffic:

```ts
const app = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON }).db('shop');
const admin = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, lane: 'admin' }).db('shop');
const jobs = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, lane: 'background' }).db('shop');
```

Each pool object applies the lanes twice:

| | At the door (calls in flight) | For a MongoDB connection (the gate) |
|---|---|---|
| `admin` | Up to `adminReserve` (4) above the object's limit: gets in when user calls have filled it | Strict priority, 2 reserved slots no other lane may use |
| `user` | Up to the limit (`POOL_MAX_INFLIGHT`) | Weight 6 |
| `batch` | Up to 75% of the limit | Weight 3 |
| `background` | Up to 50% of the limit | Weight 1 |

A low-priority call that is refused at the door spills to another object or waits, like any busy
call; it never takes room user calls need. Change the shares with `laneShares` and the admin
reserve with `adminReserve` in `defineMongoObject`; the lanes themselves with `lanes`
([Admission control](admission.md)).

## Encoding

| Codec | On the wire | Use it when |
|---|---|---|
| Relaxed Extended JSON (default) | text | Most apps; readable in logs. |
| `bsonBinaryCodec(BSON)` | BSON bytes | Large documents, `Binary` data, or many 64-bit integers: smaller and faster to encode. |

Pass the same codec on both sides:

```ts
import { BSON } from 'mongodb';
import { bsonBinaryCodec } from 'mongo-edge-pool/db';
const codec = bsonBinaryCodec(BSON);
export class MongoPool extends defineMongoObject({ base: DurableObject, MongoClient, bson: BSON, codec }) {}
const db = mongoEdge({ pool: env.MONGO_POOL, uri: env.MONGODB_URI, bson: BSON, codec }).db('shop');
```

## The three sides

### `defineMongoObject(options)`: the pool object

| Option | Default | What it does |
|---|---|---|
| `base` | required | `DurableObject` from `cloudflare:workers`. Cloudflare allows RPC only on classes that extend it. |
| `MongoClient` | required | `MongoClient` from `mongodb`, or any compatible class. MEP never imports a driver. |
| `bson` | none | The driver's `BSON`, so values use the driver's own classes. |
| `coordinator` | `'MONGO_COORDINATOR'` | The coordinator's binding. Required; `false` runs without one (tests only: no global budget). |
| `beatMs` | `1000` | Least time between two heartbeats of one object. |
| `waitQueue` | `8` | When every object is full, an object queues up to this many times its in-flight limit more. `0`: refuse. |
| `uriVar` | `'MONGODB_URI'` | The variable read when a request carries no connection string. |
| `clientOptions` | `{}` | Extra `MongoClient` options, merged over [`edgeClientOptions()`](configuration.md#mongodb-client-settings). |
| `lanes` | admin, user, batch, background | Admission lanes, most important first. See [Admission control](admission.md). |
| `targetDelayMs` | `10` | Refuse new work while a standing queue longer than this exists, so the Worker sends it elsewhere. `null` turns it off. |
| `maxDocuments` | `10000` | The most documents one collected cursor may return. Streaming has no limit. |
| `cursorIdleMs` | `30000` | A streamed cursor with no page requested for this long is closed. |
| `transactionIdleMs` | `30000` | A transaction with no call for this long is aborted. |
| `idempotencyCollection`, `idempotencyTtlSec` | `'mep_idempotency'`, `86400` | Where idempotency keys are kept, and for how long. |
| `consolidate` | `true` | Identical reads in flight at the same time share one execution. |
| `batch` | off | Micro-batching: `{ windowMs: 2, maxSize: 100, findById: true, inserts: false }`. |
| `board` | off with a coordinator | Mirror the pool table into a MongoDB collection (`mep_pool`, one row per object). |
| `deny` | `[]` | Methods to refuse. `watch` is always refused. |
| `laneShares` | `{ batch: 0.75, background: 0.5 }` | The share of the in-flight limit each lane may use. |
| `adminReserve` | `4` | In-flight calls above the limit that only strict lanes (admin) may use. |
| `maxReplyBytes` | 30 MiB | The largest reply. Workers RPC carries at most 32 MiB; larger results fail with `MongoEdgeResultTooLarge` and should be streamed. |
| `pageBytes` | 4 MiB | Target size of one streamed page (measured when `bson` is given). |
| `codec` | Extended JSON | How arguments and results are encoded. Must match the client's. |

The pool size, idle close and in-flight limit come from the object's environment through
[`readPoolConfig`](configuration.md). Set `POOL_MAX_CONNECTIONS` to derive `maxPoolSize` from a
cluster-wide connection budget.

### `defineMongoCoordinator(options)`: the coordinator

| Option | Default | What it does |
|---|---|---|
| `base` | required | `DurableObject` from `cloudflare:workers`. |
| `budget` | none | Concurrent operations shared by every object of a pool. `DB_GLOBAL_BUDGET` overrides it. Unset: no budget, only the pool table. |
| `leaseTtlMs` | `30000` | A lease lasts this long without a heartbeat. |
| `maxPerObject` | unlimited | The most permits one object may hold. |
| `freshMs` | `5000` | Heartbeats older than this are not shared. |

### `mongoEdge(options)`: the Worker client

Cheap to call per request: routing state lives once per isolate and binding.

| Option | Default | What it does |
|---|---|---|
| `pool` | required | The binding, for example `env.MONGO_POOL`. |
| `uri` | none | The connection string. Each distinct string gets its own objects. Without it, objects read `uriVar`. |
| `bson` | none | The driver's `BSON`, so results are the driver's classes. |
| `size`, `maxAttempts` | 4, 2 | Pool shape. Spread `...readPoolConfig(env)` to read them from variables. |
| `location` | none | A location hint near your cluster, or `'auto'` to measure every region once. |
| `rampRatio`, `busyRatio`, `hintTtlMs` | 0.6, 0.85, 2000 | Where spilling starts, where an object counts as busy, and how long that is remembered. |
| `timeoutMs` | `10000` | Time budget per call. The remaining budget travels with the call, so objects never start work you will not wait for. |
| `waitWhenFull` | `true` | When every object is full, wait in one object's bounded queue instead of failing. |
| `lane` | `'user'` | Admission lane for this client's calls. Create a second client with `lane: 'admin'` for admin routes. |
| `hedge` | on | Hedged reads: `{ quantile: 0.95, minMs: 20, ratio: 0.05, warmupSamples: 50 }`, or `false`. |
| `retryBudget` | 10% + 10/s | Caps overflow retries so a saturated pool cannot multiply its own load. |
| `batchSize` | `100` | Documents per page when streaming a cursor. |
| `waitUntil` | none | Pass `ctx.waitUntil` so warm-ups and shared hints outlive the response. |
| `shareHints` | `true` | Share busy hints with other isolates in the same data center through the Cache API. Cloudflare documents the Cache API for custom domains; on `workers.dev` and in dashboard previews it may do nothing, and then each isolate keeps its own hints. Nothing else changes. |
| `analytics` | none | A Workers Analytics Engine dataset: one data point per call (latency, outcome, object). |
| `consolidate` | `true` | Ask objects to share identical concurrent reads. |
| `codec` | Extended JSON | Must match the objects'. |

`edge.keepWarm(n)` connects the first `n` objects; call it from a
[cron trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) to remove
the first-request delay. `edge.placement()` returns the location in use.

## Errors

Every error is a `MongoEdgeError`, so one `instanceof` catches them all.

| Error | When | What to do |
|---|---|---|
| `MongoEdgeBusyError` | Every object was full, and waiting did not get a slot before the deadline (or `waitWhenFull` is off). | Answer `503` with `Retry-After: ceil(retryAfterMs / 1000)`. Nothing ran. |
| `MongoEdgeTimeoutError` | No answer within `timeoutMs`. | A write may or may not have run: use an [idempotency key](#idempotency-keys) where it matters. |
| `MongoEdgeError` | The database or the driver failed, for example a duplicate key. | Read `code` (11000), `codeName`, `errorLabels` and `details` (keyValue, writeErrors). |
| `MongoEdgeError` named `MongoEdgeConfigError` | The coordinator binding or the connection string is missing. | Fix the Wrangler config; the message names what is missing. |

## Observe the pool

- **Worker:** `edge.stats()` returns this isolate's p50 and p95 latency and counters: calls,
  retries, hedges, waits, busy, timeouts, errors, warm-ups, transaction retries.
- **Pool object:** `stats()` (RPC) or `GET /stats` returns, per cluster: active work, the in-flight
  limit, `maxPoolSize`, connection opens and closes, the gate's lanes and queue delay, shared reads,
  batch sizes, open cursors and transactions, and the coordinator heartbeat (`granted`,
  `degraded`, last error).
- **Coordinator:** `stats()` or `GET /stats` returns the budget, the permits granted, every active
  object's load and location, and the placement.
- **Analytics Engine:** pass `analytics: env.MEP_ANALYTICS` and query latency by collection,
  operation and outcome with SQL.

## Cloudflare features MEP uses

| Cloudflare feature | How MEP uses it |
|---|---|
| [Durable Objects](https://developers.cloudflare.com/durable-objects/) | Each pool object holds one warm `MongoClient` per cluster; the coordinator holds the pool table and leases. |
| [Workers RPC](https://developers.cloudflare.com/durable-objects/best-practices/create-durable-object-stubs-and-send-requests/) | The client calls `execute()`, `cursorNext()`, `txCommit()` on stubs directly. Requires `extends DurableObject`. |
| [Durable Object storage](https://developers.cloudflare.com/durable-objects/api/storage-api/) | The coordinator stores leases and the placement, so a restart never grants permits twice. |
| [Location hints](https://developers.cloudflare.com/durable-objects/reference/data-location/) | `POOL_LOCATION` places new objects near your cluster; `auto` measures it. |
| [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) | Isolates in one location share busy hints, in the background. |
| [`ctx.waitUntil`](https://developers.cloudflare.com/workers/runtime-apis/context/#waituntil) | Warm-ups, heartbeats and hint sharing keep running after your response is sent. |
| [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) | Optional per-call metrics. |
| [Hibernation and billing](https://developers.cloudflare.com/durable-objects/platform/pricing/) | Objects close their connection after `POOL_IDLE_MS` and stop heartbeats, so pool and coordinator leave memory together. |
| `nodejs_compat` | Lets the MongoDB driver run in the object. |

## Limits

- Collected cursors (`await`, `toArray`) return at most `maxDocuments` documents and
  `maxReplyBytes` bytes. Stream with `for await` for more.
- A stream resumes after its object restarts only when sorted by `_id`.
- A Worker of the previous release (protocol 1) keeps working with objects of this release during a
  gradual deployment. The reverse, a new Worker calling an old object, is refused: deploy both
  together, or let objects update first.
- Change streams and tailable cursors are not supported.
- One Durable Object handles about 1,000 requests a second at most; raise `POOL_SIZE` for more.
- A transaction runs in one object: its calls cannot spread over the pool.

## Related

- [Get started](get-started.md)
- [Configuration](configuration.md)
- [Algorithms](algorithms.md)
- [Architecture](architecture.md)

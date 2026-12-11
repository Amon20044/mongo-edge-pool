# MEP self-hosted implementation plan

Status — proposal against `mep-3` at `6970a6d`. This is a delivery sequence for the Rust deployment in [Revision 4](v3.md), D12 and DR-15. DR-15 supersedes the Node host described in P9 for this deployment. Keep the existing Cloudflare runtime independent. [Local measurements](v3-benchmarks.md) establish a baseline for the gateway only.

## First milestone

A developer starts an isolated one-member replica set and one Rust gateway. Run two suites against it, first plain Node driver operations, then unchanged Mongoose models. Compare native TCP with MEP for each suite. A local Worker then runs both MEP paths using fetch. Publish the feature matrix alongside test results. This milestone is a read-only preview with a read-only database user. It is unsuitable for EGL write traffic or high availability.

    Node service → official MongoClient ───────────────────────→ private MongoDB
    Worker → plain MEP client ─────┐                                  ↑
    Worker → Mongoose adapter ─────┴→ shared driver API → HTTPS → Rust gateway

The database URI stays on the server. Give the Worker a scoped secret. Never ship it to browsers. Keep management, backup and metrics access private. No dashboard, controller service, Durable Object or custom MongoDB build is needed to execute a query.

## Native driver support is a release requirement

Provide both connection modes explicitly. Make the plain driver surface usable without installing Mongoose.

- **Direct native** — trusted Node services use the official [MongoClient](https://www.mongodb.com/docs/drivers/node/current/connect/mongoclient/) with a private MongoDB URI. Reuse one long-lived client per cluster and credential per process. Offer an optional lifecycle helper that returns the real client. Respect caller ownership for supplied clients. Preserve driver options, sessions, monitoring, change streams and error types. Direct operations bypass gateway admission. Reserve their maximum per-member socket use separately, including rolling deployments. Use distinct database roles and service-side limits. Never fail over silently to this path.
- **Managed HTTP** — expose a proposed `MEPClient` from `mongo-edge-pool/client`. Keep the application's collection queries where semantics match. The bootstrap changes. One plain client implementation owns Db, Collection, cursor, BSON, session, result and error handling. Mongoose binds to that implementation. Keep `mongo-edge-pool/http` as the lower-level transport. Do not cast the facade to the full MongoClient type or patch the official package.
- **Unchanged MongoClient through MEP** — an HTTPS URL cannot serve the [MongoDB wire protocol](https://www.mongodb.com/docs/manual/reference/mongodb-wire-protocol/). If transparent central admission for existing binaries is required, scope a separate wire-compatible listener with its own compatibility gates for topology discovery, authentication, sessions, retries, cursors and failover. A TCP pass-through does not provide operation admission or multiplexing. Exclude this listener from the HTTP preview.

Proposed parity fixture for the two plain clients

```ts
const rows = await client.db('egl').collection<User>('users')
  .find({ active: true })
  .project({ name: 1, email: 1 })
  .sort({ createdAt: -1, _id: 1 })
  .limit(20)
  .toArray()
```

Build `src/client/` before the Mongoose adapter. Use a synchronous, lazy, non-thenable find and aggregate cursor. Test the same typed query functions against both clients, including chained and option forms, BSON round trips, nulls, close and early exit. Preserve error codes, labels, key fields and bulk operation indexes. Unsupported options must fail before dispatch. Negotiate capabilities and expose a versioned support matrix for sessions, read preferences, read/write concern, indexes, watch, GridFS and commands. Do not forward arbitrary commands through the authenticated HTTP route.

Pin tests initially to the installed `mongodb` versions 7.8.0 (EGL) and 7.10.0 (MEP), plus Mongoose 9.12.3. Run the same write, transaction and failure fixtures through both plain clients before accepting the corresponding Mongoose feature. Keep Node-specific imports out of the Worker entry point. Test that the plain HTTP client bundles without Mongoose.

EGL's `src/config/db.js` calls `connection.getClient()` on open and subscribes to command and pool events. Preserve actual driver events on direct connections. For HTTP, adapt the telemetry hook to client spans and correlated gateway pool metrics before migration. Never fabricate a local socket checkout or return a fake native client.

## 1. Freeze the protocol and prove the failure cases

Start in [the gateway](../../server/src/main.rs), [HTTP client](../../src/http/index.ts) and [client tests](../../test/http.test.js). Add Rust unit tests and a disposable integration harness under `test/integration/`. Land failing cases with their fixes. Keep v1's documented single-page HTTP helper separate from Mongoose cursor semantics. Inventory callers before rejecting multi-call envelopes and version any incompatible contract.

| Case | Required behavior |
|---|---|
| Malformed filter, missing update, invalid pipeline stage, invalid duration or unsupported option | Reject before dispatch. Never substitute an empty document, drop a stage or silently ignore options. |
| Multi-call request | For the initial adapter accept exactly one operation. Reject a batch before execution. Implement bulk writes later as a dedicated operation with indexed partial results. |
| Expired while waiting | Return a structured pre-dispatch refusal. A proxy status alone never proves that nothing ran. |
| Committed insert followed by a lost, malformed or truncated reply | Surface an ambiguous write. Assert one dispatch and one stored document. Treat driver failures of uncertain outcome the same way. Never replay automatically. |
| Aggregation with output stages | Reject during preview. Authorize all referenced namespaces before allowing cross-collection pipelines. |
| Client disconnect during database work | The executing task owns the permit until the driver finishes. Bound abandoned work and expose it in metrics. Clean up waiting counters on every exit path. |

Enforce authentication and ingress limits before buffering large bodies. Cap queued requests, total bytes, decoded work and response bytes separately. Clamp caller budgets to server limits. Account for time spent reading, decoding and waiting. Recheck before dispatch. A request timeout cannot establish whether a write committed.

## 2. Deliver the plain client read path, then Mongoose

Add `src/mongoose/index.ts`, `connection.ts`, `cursor.ts`, `errors.ts` and a `./mongoose` package export. Keep Mongoose an optional peer for HTTP-only users. Start with EGL's installed version 9.12.3. Use the caller's BSON implementation and Mongoose's native collection wrapper. Install the driver once before opening connections. Avoid mutating a shared connection for different tenants.

Proposed SDK usage after this milestone

```js
import mongoose from 'mongoose'
import { mongoEdgeHttp } from 'mongo-edge-pool/http'
import { createMEPDriver } from 'mongo-edge-pool/mongoose'

const http = mongoEdgeHttp({
  url: env.MEP_URL,
  token: env.MEP_TOKEN,
  bson: mongoose.mongo.BSON
})
mongoose.setDriver(createMEPDriver(mongoose, http))
await mongoose.connect('mongodb://edge/egl', {
  autoCreate: false,
  autoIndex: false
})
```

- Add a real MongoDB ping and capability negotiation on connection open. Report connected only after success. Keep liveness independent of database availability.
- Implement findOne, countDocuments and a lazy, non-thenable find cursor. First fetch returns a bounded page and an optional opaque handle. Continue the same MongoDB cursor with next-page and close operations. Avoid offset-based restarts. Cap rows and encoded bytes, retain overflow for the next page, and return an explicit error for a single oversized document.
- Bind handles to principal, database, operation and gateway incarnation. Serialize advances, reject duplicate or out-of-order requests, and close on exhaustion, early return, disconnect cleanup or expiry. Lost cursor ownership must surface an error. Bound handle counts and idle and absolute lifetimes under DR-10.
- Implement next, toArray, async iteration and close. A page size limits one response. A query limit governs the whole result. No limit and limit zero both read through exhaustion. A materialization safety cap must fail explicitly. Encourage iteration for large results.
- Test with 151 matching users and a forced page size of 17. Expect 20, 151 and 151 rows for limit 20, omitted and zero. Compare ordered IDs, BSON types, projections, casting, hydration, lean, hooks, populate, cursor cleanup, useDb and errors against native Mongoose. Include empty results and multi-page ties with an explicit unique sort key.
- Run Node and local Workers tests separately. Verify the Worker bundle and actual fetch path. Record request count and negotiated transport through the intended proxy. A direct HTTP/2 benchmark cannot establish Worker behavior.

## 3. Enable writes and transactions behind separate capabilities

Expand only when native differential fixtures pass. Start with EGL's findOneAndUpdate, updateMany, insertMany, deleteMany, distinct, aggregation and collection bulkWrite. Verify upserts, returnDocument, write concern, ordered and unordered failures, duplicate keys and error labels. Fail explicitly on unsupported operations. Manage indexes through deployment migrations.

Store each transaction's real Rust ClientSession on its owning gateway. Strip JS session objects before BSON encoding. Route by scoped opaque handle, serialize operations inside each transaction and reserve capacity for commit and abort. A lost commit response is an unknown commit outcome. Never blindly rerun the transaction body. Test write conflicts, disconnects, expiry, gateway restarts and primary elections. For opt-in idempotency follow DR-14 and atomically commit the mutation and its recorded outcome.

EGL acceptance fixtures should include concurrent registration for the last slot, group standings updates and unordered stats bulk writes. Compare stored state as well as returned results. Keep an entire transaction on one implementation. Never switch transports mid-write after a timeout.

## 4. Automate resource management gradually

Start with a measured fixed limit. The driver owns physical pools. MEP owns the number of admitted operations. Keep a fixed emergency ceiling and a runtime switch back to the tested fixed configuration.

1. Compute a conservative application socket budget for each MongoDB member. Deduct monitoring, non-MEP clients, maintenance reserve and deployment overlap. Sum every gateway process and credential pool that could target that member. Refuse invalid configurations. A read of current free sockets is telemetry, never a reservation.
2. Use one admission queue with count, byte and time bounds. Lowering concurrency stops new admissions until active work drains. Avoid recreating the driver client on each adjustment.
3. Record offered, completed within SLO, refused, ambiguous, queue and checkout delay, active operations, checked-out sockets, process RSS, CPU, database latency and replication lag. Keep credentials and query bodies out of telemetry.
4. Run the candidate controller in observation mode. Under sustained demand probe a small increase within the ceiling. Keep it only when timely completions improve without violating latency or resource limits. Back off on sustained pressure. Use cooldown, minimum sample size and a conservative fallback for missing signals. Tune these values from traces.
5. Replay steady, burst, slow-query, mixed read/write, cold-start and failover workloads against fixed and adaptive modes. Require all Revision 4 controller gates before enabling automatic control by default. Reject improvements bought with duplicated writes, unbounded memory, starvation or hidden queueing.

For a second gateway start with static shares including rolling deployments. Add dynamic leases only when measurements justify DR-11. Stateful handles must reach their owner or fail explicitly.

## 5. Package and roll out

- **Local** — ship a Compose example with pinned images, replica-set initialization, generated development credentials, health checks, seeded fixtures and a repeatable compatibility command. Use a separate process for the native reference.
- **Private pilot** — run near the database with TLS, scoped credentials, private metrics, redacted logs, graceful drain and off-host backups. Demonstrate restoration to a clean deployment before accepting real writes.
- **Production** — use redundant gateways and a three-data-member replica set across failure domains if automatic failover is required. Test elections, gateway loss, a rolling upgrade and restoration against declared recovery objectives.
- **Measurement** — compare raw MongoDB, gateway, Mongoose over HTTP and actual application routes. Include the existing EGL handler close to MongoDB as a control for transaction-heavy routes. Report offered operations, completed operations, application requests, latency percentiles, refusals, cost and load-generator saturation separately. Verify the real Worker-to-Singapore path before making capacity claims.
- **Migration** — start with a bounded read route behind a flag. Compare against native results on stable fixtures. Enable writes per complete workflow after parity and fault tests. Roll back new traffic via the flag, drain existing handles and reconcile ambiguous writes before replay.
- **Management** — expose health, config validation, metrics, backup age and restore results through a CLI first. A later dashboard consumes the same private interface. Its outage must leave database operations functional.

## References

[Mongoose driver API](https://mongoosejs.com/docs/api/mongoose.html#Mongoose.prototype.setDriver%28%29) · [Rust connection pools](https://www.mongodb.com/docs/drivers/rust/current/connect/connection-options/connection-pools/) · [Rust transaction constraints](https://www.mongodb.com/docs/drivers/rust/current/crud/transactions/) · [Replica-set architecture](https://www.mongodb.com/docs/manual/core/replica-set-architecture-three-members/)

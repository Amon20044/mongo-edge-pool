# mep-server: self-hosted MongoDB Edge Pool

MongoDB over HTTPS+BSON for code that can't keep a database connection open (Cloudflare Workers, Vercel,
Lambda), run on your own VPS next to your database. MongoDB's official Rust driver owns the connections;
mep-server owns what happens above them:

- **Admission:** at most `MEP_MAX_POOL_SIZE` operations run at once, the same as the sockets.
- **Bounded queueing:** a request waits for a slot at most `MEP_QUEUE_MS`, then gets `503` with
  `Retry-After`, and nothing ran.
- **Deadlines:** reads get `maxTimeMS` from the caller's remaining budget.
- **Auth:** bearer-token auth and a database allowlist.
- **Transport:** HTTP/1.1 and HTTP/2 on one port, with a high stream limit so requests never queue in
  the transport.

Client: `mongoEdgeHttp` from `mongo-edge-pool/http` (see docs/http-client.md).

## Run

```sh
cd server && cargo build --release
MONGODB_URI='mongodb+srv://user:pass@cluster/db' MEP_TOKEN='a-long-random-secret' \
MEP_DATABASES='app' MEP_LISTEN='127.0.0.1:8787' ./target/release/mep-server
```

Put it behind TLS (Caddy, nginx or a Cloudflare Tunnel) for anything beyond localhost. **Always set
`MEP_TOKEN` and `MEP_DATABASES` on a reachable host.** The MongoDB user in `MONGODB_URI` should have
only the roles your app needs.

| Variable | Default | Meaning |
|---|---|---|
| `MONGODB_URI` | required | The cluster. One server process holds one driver Client (one pool per MongoDB node). |
| `MEP_LISTEN` | `127.0.0.1:8787` | Address and port. |
| `MEP_TOKEN` | none (no auth) | Bearer token clients must send. |
| `MEP_DATABASES` | any | Comma-separated databases clients may use. |
| `MEP_MAX_POOL_SIZE` | `64` | Sockets per MongoDB node, and the most operations running at once. Size it with `bench/capacity.mjs --sockets-for <rate>`. |
| `MEP_MAX_CONNECTING` | `8` | Sockets opened at once per node, which sets the speed of a cold start. |
| `MEP_QUEUE_MS` | `200` | The longest a request waits for a slot before `503`. Set it to about your latency target minus a typical query time. |
| `MEP_H2_MAX_STREAMS` | `4096` | HTTP/2 streams per connection. Keep it above the concurrency you expect, so waiting happens only in admission. |
| `MEP_MAX_BODY_BYTES` | 4 MiB | The largest request body. |
| `MEP_ADMISSION` | `1` | `0` turns admission off. Use it only to measure a bare gateway. |

## Protocol

`POST /v1/execute`, `content-type: application/bson`, body
`{ v: 1, db, calls: [{ coll, op, args: [...] }], budgetMs?, queueMs? }`.

The reply is BSON: `{ ok: true, data }`, `{ ok: false, busy: true, reason, retryAfterMs }` (HTTP 503) or
`{ ok: false, error: { name, message, code, errorLabels } }`.

`GET /v1/stats` returns counters as JSON.

Operations: `findOne`, `find` (sort, limit up to 10,000, skip, projection), `countDocuments`,
`aggregate`, `insertOne`, `updateOne`, `deleteOne`. Writes run at most once; mep-server never retries
them itself.

## Measured (local, v3-benchmarks.md §0.4–0.5)

The setup: a 3-node local replica set at 200 ms per operation and 450 sockets. Its raw-driver ceiling
is about 2,180 ops/s.

- 100% fulfilled at 2,000 and 2,100 offered/s.
- 2,182–2,193 ok/s within 500 ms at 2,500–3,000 offered/s (the excess is refused fast).
- 0.3–0.4 cores of CPU.
- With admission off (a bare gateway), goodput within 500 ms fell to 255/s at 2,500 offered and 98/s at
  3,000 offered.

Not yet supported:
- cursors beyond one `find` page;
- transactions and sessions;
- tenant quotas;
- multi-host budgets;
- the Mongoose adapter.

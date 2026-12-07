# Example: a Worker with MongoDB

This Worker reads and writes MongoDB through a pool of Durable Objects. It shows the full setup:
progressive overflow, scale to zero, an admin object outside the pool, and a health route for
`pool.warm()`.

| Route | Runs on | Description |
|---|---|---|
| `GET /items` | The pool | Returns the 20 newest items. |
| `POST /items` | The pool | Inserts `{ "name": "..." }`. |
| `GET /admin/stats` | The `admin` object | Returns the item count and the host's state. It queues instead of being refused, and never waits behind `/items`. |
| `GET /health` | The pool | A cheap route that opens the connection. Used by `pool.warm()`. |

## Prerequisites

- A Cloudflare account. Durable Objects with SQLite storage are available on the Workers Free and
  Paid plans.
- A MongoDB cluster, for example a free [MongoDB Atlas](https://www.mongodb.com/atlas) cluster.
- Node.js 20 or later.

## Run locally

1. Install dependencies:

   ```sh
   npm install
   ```

2. Copy `.dev.vars.example` to `.dev.vars`, and set `MONGODB_URI` to your connection string.

3. Start the development server:

   ```sh
   npm run dev
   ```

4. Send requests:

   ```sh
   curl -X POST http://localhost:8787/items -H 'content-type: application/json' -d '{"name":"first"}'
   curl -i http://localhost:8787/items
   curl http://localhost:8787/admin/stats
   ```

   The `Server-Timing` header on each response shows which object answered.

## Deploy

1. Set `POOL_LOCATION` in `wrangler.jsonc` to the location hint closest to your cluster.
2. Store the connection string as a secret:

   ```sh
   npx wrangler secret put MONGODB_URI
   ```

3. Deploy:

   ```sh
   npm run deploy
   ```

If your cluster restricts network access, allow connections from Cloudflare. For Atlas, add the
addresses in **Network Access**.

## How this example uses the package

- `hostFor(env)` creates one host per isolate at module scope. It reads `POOL_IDLE_MS` and
  `POOL_MAX_INFLIGHT` with `readPoolConfig`, and logs any invalid values.
- `PoolObject.fetch` serves every request through the host. The admin object passes
  `{ admit: false }`, so it queues requests instead of refusing them.
- The Worker sends `/admin/*` to `pool.object('admin')` and everything else to `pool.fetch()`.

Read the [package README](../../README.md) for the full API.

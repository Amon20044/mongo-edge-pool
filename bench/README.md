# Benchmarks

These scripts measure mongo-edge-pool against a real MongoDB server. `connect-vs-pool.mjs` compares
three ways to run the same query: a new client for every request, one shared client, and
`createPoolHost`. `overflow.mjs` runs a whole pool in one process, with a separate host and
`MongoClient` for every object, and shows objects waking under load and closing when it stops.
`remote.mjs` sends a fixed request rate to a deployed Worker and summarizes the `Server-Timing`
entries the pool adds. The local scripts start their own `mongod` with `mongodb-memory-server`, so
you need only `npm ci`. Every script prints a table and writes JSON with the environment and
parameters to `bench/results/`. Results and how to read them are in
[docs/benchmarks.md](../docs/benchmarks.md).

```sh
npm ci

npm run bench                     # both local benchmarks, short durations (about 6 minutes)
npm run bench:connect             # 10 s per case, 24 cases (about 9 minutes)
npm run bench:overflow            # 7 load steps of 5 s, then 6 s of idle
npm run bench:remote -- https://my-api.example.workers.dev/items --rps 50 --duration 30

# Or call the scripts directly; --help lists every flag.
node bench/connect-vs-pool.mjs --duration 5 --concurrency 1,64 --ops find --modes B,C
node bench/overflow.mjs --steps 1,8,32,4 --step 3 --max-inflight 8 --idle-ms 2000
node bench/remote.mjs https://my-api.example.workers.dev/items --rps 50 --duration 30 --concurrency 64 --out run.json
node bench/summary.mjs bench/results/reference/*.json   # Markdown tables from result files
```

| File | What it is |
|---|---|
| `connect-vs-pool.mjs` | Connect per request (A), one shared client (B), `createPoolHost` (C), at several concurrencies. |
| `overflow.mjs` | Progressive overflow and idle close with a fake Durable Object namespace and real sockets. |
| `remote.mjs` | Open-loop load test for a deployed Worker. No dependencies. |
| `summary.mjs` | Markdown tables from result files (used by the `bench` workflow). |
| `lib.mjs` | Shared helpers: flags, percentiles, environment, the MongoDB server, tables. |
| `results/reference/` | The runs quoted in `docs/benchmarks.md`. Other result files are not committed. |

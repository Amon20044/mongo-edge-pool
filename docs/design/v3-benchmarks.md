# MEP 3.0.0: benchmark record, blockers, and the simplification plan

Branch `mep-3`, 2026-12-11. Nothing published or merged. EGL production and staging were not touched.
This is the complete record of the 3.0.0 measurement work: every run, the command that reproduces it, what it
proved, and what is still open. Raw results are JSON files (git-ignored) under `bench/cloudflare/results/`
and `bench/playground/results/`, named `<label>-<prefix>.json`.

Claims follow the v3 taxonomy:
- **R** is routing throughput with a fake driver.
- **D** is database throughput.
- **G** is goodput: successful calls within the SLO (500 ms end to end unless stated).

"Ok/s" is measured over wall time, including the drain after the step ends.

## 0. Corrections (read these first; added after the source audit and two external reviews)

| Claim made earlier in this file | What the record supports |
|---|---|
| Fix 1 reached "97% of the raw driver ceiling" | Fix 1 runs: 2,001–2,009 ok/s at 3,000/s = **92%** of 2,179. Only the later coordinator-on run (2,103) is 96.5%. All of these are **ok completions, not goodput within the SLO** (goodput at 3,000/s offered was 118–137/s before fix 2, and 1,265–1,430/s with `queueMs` 200). |
| Fix 1 = reserve + refusal hold | The reserve never reached coordinated mode: `CoordinatorTable` used `connectionBudget(env)`, not `config.cellConnections` (B1). **The measured gain is the refusal hold's** (the hold-only run: 1,633 / 1,989 ok/s). |
| "7.5–14 attempts per call" (O2, §2.3) | The metric divided all attempts by **accepted** calls (B4). Per **offered** call it was 2.03× at 800/s. The real retry defect is the wait branch bypassing the retry budget. |
| The coordinator gives "2.7×" | Confounded: the coordinator-off path used the defective static planner (B5: two copies assumed, 6 monitors per node). The A/B compares coordination plus a correct budget against no coordination plus a wrong budget. It shows the static planner is broken, not the coordinator's own value. Re-measure after `planStaticShare`. |
| Raw driver vs MEP are the same work | Close, not identical. `raw.mjs` is 100% `findOne`, closed loop, one client. The MEP runs are open loop, 95% `findOne` + 5% `insertOne`, end to end through RPC. The proxy adds `op-ms` to both. Compare the ceilings as "same order", not to the percent. |
| "The playground matches Cloudflare" | It matched the **error rates** (S8 fitted, S32 predicted). It does **not** reproduce Cloudflare's multi-second tail at 4,800/s, nor shared-isolate memory pressure (one thread per object), eviction or deploy semantics. Tail-latency fixes must be proven on Cloudflare. |
| `rpc-cpu-us 250` "predicted S32" | One fitted parameter, one held-out configuration. That is evidence of direction and magnitude, not a validated model. |

The plan of record is [v3.md](v3.md) **Revision 4**. Where §5 and §7 below differ from it, Revision 4 wins.

### 0.1 Session 3 (2026-12-11 evening): machine contention and the first P0 results

- **The machine was overloaded during these runs.** Load average was 9–21 on 10 cores; `Scrut Endpoint Agent` sat at 100% CPU, plus VS Code and a VM.
  - The same code at 2,000/s gave 1,611 and 1,953 ok/s in back-to-back runs.
  - Object event-loop delay tracked it (50–150 ms vs 220–360 ms).
- **The raw-driver control was unaffected:** 2,182 ops/s at load 18, vs 2,179 earlier. So the proxy and mongod are not the bottleneck under contention; MEP's own threads are, which makes **MEP CPU per request** a first-class metric.
- **P0 re-run with the reserve really wired** (B1): the primary's peak was 481–485 (every earlier run hit 500).
- **Throughput comparisons from this session are inconclusive** under the noise:
  - B2 gate-load A/B: 2 runs each, the spread is larger than the difference;
  - reserve 0 vs default.
- **Rule from now on:** interleaved A/B, at least 3 runs each, a raw-driver control in the same window, and the load average recorded. Better still, a quiet machine.
- **Capacity model** (`bench/capacity.mjs`, Erlang C): at 450 sockets and S 204 ms it predicts a ceiling of 2,206/s (measured 2,179–2,182) and < 0.1% refusals at 2,000/s. MEP's 13–25% refusals at 2,000/s are therefore MEP's own losses: uneven routing and CPU.

### 0.2 Session 4: B2 A/B (3 repetitions) and where MEP's CPU goes

**Setup:**
- Playground commit `3220643` (src unchanged through `c692ca5`); local M0 stand-in, unthrottled, 200 ms per op.
- 8 objects, budget 500, `queueMs` 200, steps 1,000/2,000/3,000 × 20 s.
- Order alternated per repetition; a raw-driver control before, between and after.
- Log: `bench/playground/results/ab-b2-3220643.log`; JSON per run: `q-b2-h*-r*-*.json`.

| ok/s (goodput ≤ 500 ms) | 2.x host load (`--host-load 1`) | B2 gate load (`--host-load 0`) |
|---|---|---|
| 2,000/s offered | 1,862 (1,506) · 1,943 (1,799) · 1,865 (1,511) | 1,923 (1,726) · 1,606 (1,068) · 1,663 (1,234) |
| 3,000/s offered | 1,843 (1,031) · 1,863 (1,024) · 1,810 (1,035) | 1,210 (528) · 1,643 (835) · 1,674 (896) |
| Raw-driver controls | 2,183 → 2,171 → 2,168 → 2,158 ops/s | |

**Verdict: B2 is not shown to help, and at 3,000/s it is worse.** Attempts per offered call rose from 1.63 to 1.66–1.88.
- B2's default stays as committed for now, but it is **not credited**.
- It is re-tested only after per-call CPU falls, because with every loop saturated, accurate "full" signals only add spills.

**The constraint in every run: MEP CPU per call.**

| Offered | Object ELU (event-loop utilization) | GC per object | CPU per offered call |
|---|---|---|---|
| 1,000/s | 0.07–0.15 mean | 1–68 ms/s | 0.42–0.97 ms |
| 2,000/s | 0.75–0.87 mean, max 1.00 | 145–168 ms/s | 1.6–2.1 ms |
| 3,000/s | 1.00 | 174–230 ms/s | 0.95–1.44 ms |

- The machine's load average rose from 2.7 to 43 during the runs, while the raw controls moved ≤ 1.2%. **The load is MEP's own threads, not other apps.**
- This refutes the "external contention" hypothesis of §0.1 as the main cause. The machine was quiet (2.7) when the runs started.

**CPU profile** (`--cpu-prof`, all threads, 2,000/s, 12 s; busy time of the 8 object threads, idle excluded):

| Share | Component |
|---|---|
| 24.5% | **Garbage collection**, the largest single cost |
| 10.0% | V8 "program" (native, unattributed) |
| 8.5% + 6.4% + 1.1% | driver: operations, CMAP/wire, SDAM |
| 7.3% | BSON (driver replies) |
| 8.0% + 5.0% | MEP object/host and admission |
| 2.2% | `OverloadError` construction: a stack trace captured on every refusal |
| 1.5% | `MongoClient.db()` called on every operation |
| ≈3.5% | per-call timers (`setTimeout` / `listOnTimeout`) |
| ≈4% | microtasks and `postMessage` |
| 2.5% | emulator RPC (`cf.mjs`), so the playground itself is a small part |
| ≈2.2% | module compile (startup; not steady state) |

A sampled heap profile (`--heap-prof`) shows only allocations alive at the end (startup code). It cannot attribute GC churn and was discarded.

**Next, in order:**
1. Find the allocation sources: `--trace-gc` plus counters per call (codec, driver options, promises/closures, timers).
2. Fix the cheap, certain costs: stackless `OverloadError`; cache `Db`/`Collection` per runtime; one timer per queue instead of one per waiter (§D7 already).
3. Re-measure **CPU µs per call at a fixed, unsaturated rate** (1,000/s), which is far less noisy than saturated throughput. Then the 2,000/3,000 A/B again.

### 0.3 E-B1: fixed client vs generation swap vs geometric blocks (3 repetitions)

**Setup:**
- `bench/playground/blocks.mjs`, against the local cluster (200 ms per op).
- Demand phases 8 → 64 → 16 → 48 → 4 concurrent ops, 8 s each; the same semaphore target for every strategy.
- Order alternated per repetition. Raw: `results/eb1-run.log`, `results/eb1-be1311b-*.json`.

| | fixed (one client, maxPoolSize 64) | swap (one client per size) | blocks (4,4,8,16,32) |
|---|---|---|---|
| ok/s by phase (3 runs) | 37–39 / 305–307 / 84 / 234 / 24–25 | 39 / 303–305 / 84 / 231–232 / 25 | 38–39 / 281–310 / 84 / 230–235 / 25–26 |
| Handshakes | 64 | 140 | 96 |
| Peak physical sockets (3 nodes, incl. monitors) | 67 | 75–78 | 79 |
| Mean reserved vs in use | 67 vs 28 | 32 vs 28 | 40–41 vs 27–28 |
| SDAM heartbeats | 15 | 19–23 | 51–54 |
| Process CPU per 1k ops | 288–480 ms | 382–447 ms | 263–455 ms (the spread is larger than the differences) |

**Reading:**
- **No goodput difference** at this scale.
- The strategies trade **reservation tightness** (swap 1.1×, blocks 1.5×, fixed 2.4× of use) against **handshakes** (fixed 1×, blocks 1.5×, swap 2.2×) and **SDAM / monitoring** (blocks 3.5× heartbeats, +1 monitor per block per node).
- Locally a handshake is cheap. On Atlas it costs TLS + SCRAM (about 20–100 ms and mongod CPU), so the handshake count matters more there.

**Decision DR-8: blocks stay the plan, not yet locked.** The deciding variable is the **resize rate** of real workloads. Two measurements are next:
1. resizes per minute during playground ramps and the M0 throttle;
2. the cost of one handshake against real Atlas (bounded, free tier).

Then the choice is, per resize, `handshakes × cost` against `over-reservation × budget scarcity`. If the resize rate is low, swap wins (tightest reservation). If it is high, fixed or large blocks win.

### 0.4 Session 5: per-call cost, the laptop's scheduler, and the Rust server (`server/`)

**Per-call cost, single process** (`bench/percall.mjs`, median of 3–5 runs):

| Path | CPU µs per call | Bytes allocated per call |
|---|---|---|
| MEP object, instant fake driver | 4.1 | 11,373 |
| `mongoEdge` client + object | 7.9 | 18,685 |
| A refusal | 0.7 | 2,753 |
| Raw driver, pool 8, ~2.6k ops/s | 125–150 | 44,893–49,329 |
| MEP object + driver, pool 8 | 181–226 | 62,343–62,898 |

- MEP adds about 50–75 µs and 13–17 KB per call over the driver at the same rate.
- `Db`/`Collection` handle cache: −8% bytes per call; CPU change within noise (not credited).

**Why the playground saturated:**
- This M5 has 4 performance and 6 efficiency cores.
- 8 worker threads doing identical work took 473–508 ms of CPU and 679–740 ms of wall time, against 315 ms for one.
- The whole playground used 3–4 of 10 cores while object event loops sat at ELU 1.0. Threads were waiting for cores and running on efficiency cores.
- Foreground apps (a video call, Chrome, a VM, the Scrut agent) took the fast cores.
- **The playground's ceiling there is this laptop's scheduling, not MEP's CPU.** Its throughput numbers are not progress or regression evidence.

**Rust server** (`server/`, official `mongodb` 3 driver, Tokio, Axum; one shared Client, max_pool_size 450, permits = sockets, `queueMs` 200):

| Correctness | 9/9 checks pass (`bench/server-check.mjs`) |
|---|---|
| Results | findOne, find sort/limit, countDocuments |
| Auth and scope | bad token 401, database outside scope 403, unsupported op 400 |
| Writes | insertOne, duplicate key → 11000 (run once, not retried), deleteOne |

**Load, warm, `bench/server-load.mjs`** (open loop, 95% findOne / 5% insertOne, same local cluster at 200 ms/op; the raw-driver ceiling that day was 2,158–2,183/s):

| Offered | HTTP/1.1 keep-alive (3 runs) | HTTP/2, hyper default stream limit (3 runs) | **HTTP/2, `MEP_H2_MAX_STREAMS` 4096 (3 runs)** |
|---|---|---|---|
| 2,000/s | 100.00% · 1,979–1,980 ok/s · p99 223–259 | 100.00% · 1,978–1,980 · p99 229–257 | **100.00% · 1,979–1,980 · p99 219–257** |
| 2,100/s | 100.00% · 2,072–2,078 · p99 259–282 | 100.00% · 2,077–2,078 · p99 221–244 | **100.00% · 2,078–2,079 · p99 219–220** |
| 2,500/s | ok 2,177–2,184 = goodput; p99 ~415 | ok 2,159–2,181 but **goodput 262–264** (p50 1.3–1.5 s) | **ok = goodput 2,186–2,193; p99 412–415** |
| 3,000/s | (earlier: 1,612 ok/s, p99 4.4 s; network errors under high machine load) | — | **ok = goodput 2,185–2,188; p99 415–416** |

**Server-side figures:**
- CPU: 0.30–0.43 cores in total, 144–205 µs per successful call.
- Sockets created: 450 for 518k ok calls, 0 closed, 0 checkout failures.

**Networking findings, each with its fix:**
1. **HTTP/1.1 couples concurrency to connections.** Under rising latency, the client opened thousands of sockets and hit network errors (11k–20k per step in two runs at load 13–27). Fix: HTTP/2 multiplexing.
2. **HTTP/2 queued invisibly in the transport** once the per-connection stream limit was reached, so MEP's admission never saw the excess. Fix: the server advertises 4,096 streams per connection (16 sessions gave the same result: 2,126–2,160 goodput). Waiting now happens only in admission, bounded by `queueMs` and refused fast with Retry-After.
3. TCP_NODELAY on accepted sockets.

**Local targets** (2,100+ sustainable ok/s; ≥ 99.9% at 2,000 offered; goodput reported separately) are **met by the Rust server in every repetition**, with no safety mechanism disabled and no semantic change. Open:
- cold start: the first 1,000/s step with sockets not yet open gave 88% (`maxConnecting` 2 per pool);
- not yet compared with a minimal Axum gateway without MEP admission (the review's control);
- not yet measured on a real VPS pair.

### 0.5 Session 6: cold start, the bare-gateway control, and the HTTP client

- **Cold start** (a fresh server, the first 20 s at 1,000/s, 2 runs each). This motivated the server
  default of 8.

  | `MEP_MAX_CONNECTING` | Fulfilled | Goodput ≤ 500 ms | p99 |
  |---|---|---|---|
  | 2 | 99.92% | 921–923/s | 655–657 ms |
  | 8 | 100.00% | 990/s | 223–227 ms |

- **The control the review asked for: a bare gateway** (`MEP_ADMISSION=0`), 3 runs each, warm, HTTP/2.

  | Offered | Admission on: ok/s · goodput (p99) | Admission off: ok/s · goodput (p99) |
  |---|---|---|
  | 2,000/s | 1,978–1,980 · 1,978–1,980 (228–270 ms) | 1,979 · 1,979 (231–237 ms) |
  | 2,500/s | 2,179–2,190 · **2,179–2,190** (414–416 ms) | 2,183–2,194 · **255–257** (2.77–2.83 s) |
  | 3,000/s | 2,182–2,186 · **2,182–2,186** (415–417 ms) | 2,185–2,193 · **98–99** (7.28–7.35 s) |

  Below capacity the two are identical. Above it, admission is worth **8.5× the goodput at 2,500/s and
  22× at 3,000/s**.
- **`mongoEdgeHttp`:** 6 unit tests (155/155 in the suite), and 10/10 live checks against mep-server
  (`bench/server-check-client.mjs`).

## 1. Where each number comes from

| Setup | What it is | Cost |
|---|---|---|
| **Cloudflare** (`bench/cloudflare/`) | The real Workers and Durable Objects. Generator DOs fire open-loop load at MEP pool objects through the fake driver (5 ms per op). | Paid; paused on 2026-12-11. |
| **Atlas M0** `ysbb16r` (AWS Singapore) | The real free cluster. Used for the database ceiling (M1/M2) and EGL staging (M3). | Free tier |
| **Playground** (`bench/playground/`, new) | Cloudflare emulated locally, with real MEP code, a real driver and a real MongoDB. | Free |

What the playground is made of:
- **`m0.mjs`:** a local three-member replica set (mongod 8.2, SCRAM auth) with a 500-connection limit per node. A wire proxy adds:
  - delay (SIN↔AWS RTT 2 ms);
  - the TLS setup cost;
  - Atlas M0's documented throttle (100 data ops/s; past it, a 1 s cooldown on that connection);
  - optional server time per op (`--op-ms`).
- **`cf.mjs` + `object-thread.mjs`:** each pool object runs in its own thread, with its own event loop and a 128 MB heap. RPC uses real structured clone with one-way latency. Errors have Cloudflare's shape, including "Durable Object is overloaded".
- **`gen-thread.mjs`:** virtual Worker isolates in SIN (users 3 ms away), BOM (DO RTT 60 ms) and DEL (80 ms). The arrivals are open-loop, and the latency is end to end including the user's last mile.
- **`constraints.mjs`:** every Cloudflare and Atlas limit used, with its source URL.
  - Undocumented values are marked `assumed`: the overload queue thresholds and the per-call runtime CPU.
  - Region RTTs are assumed from public figures.

**Fidelity.** On its own, Node on an Apple M5 serves a call far more cheaply than a Durable Object does:
- Without calibration, the playground did not reproduce the Cloudflare collapse (S8 at 4,800/s: 0% errors locally, against 11–19% on Cloudflare).
- One parameter, `--rpc-cpu-us 250` (CPU burned per delivered call), was fitted on S8 and then used to predict S32 without refitting:

| Fake driver, 4,800/s offered | Playground | Cloudflare |
|---|---|---|
| S8 (fitted) | 88.8% ok, 11.2% errors | 80–89% ok, 10.8–19.4% errors (5 runs) |
| S32 (predicted) | 99.3% ok, 0.7% errors | 99.75–99.88% ok, 0.12–0.25% errors (4 runs) |

It agrees on direction and order of magnitude and is a little pessimistic. It does not reproduce Cloudflare's multi-second latency tail at 4,800/s.

**Reproduce:**

```sh
npm run build
node bench/playground/m0.mjs up [--ops-per-sec 100 | 0] [--op-ms 0 | 200] &      # local M0 stand-in
node bench/playground/raw.mjs --conc 450                                          # database ceiling, no MEP
node bench/playground/run.mjs --size 8 --budget 500 --steps 250,1000,2000,3000 --step-sec 20 [--queue-ms 200] [--coord 0] [--reserve 0] [--adaptive '{"growToDemand":false}'] --label X
node bench/playground/run.mjs --mode fake --size 8 --budget 1000 --steps 1600,4800 --isolates 96 --mix sin:1 --rpc-cpu-us 250   # Cloudflare-calibrated routing
node bench/playground/m0.mjs down
```

## 2. Transcript: what was run, in order

### 2.1 Before revision 2 (Cloudflare and Atlas)

| Id | Run | Result |
|---|---|---|
| M1 | Raw driver → Atlas M0, concurrency 8 and 64 | **D ceiling 106–117 ops/s**, the M0 throttle. More concurrency does not help. |
| M2 | MEP → Atlas M0 | 100 req/s fine; at 200 req/s, 30% wait timeouts and p50 5.1 s. |
| M3 | EGL staging API from Cloudflare | p50 13 ms and p95 30–37 ms up to 100 req/s. Knee between 100 and 150 req/s (p95 2.4 s). |
| M4–M5 | Fake driver, 8 objects | 3,200/s gave 3.85% overloaded errors. After spilling on overloaded errors, 0 errors at 4,800/s (warm objects, budget 200). |
| M6 | 32 objects "worse than 8" | **Retracted in E1**: it compared warm objects at budget 200 with cold objects at budget 1000. |

### 2.2 E0/E1 on Cloudflare (fake driver, fresh objects, steps 1,600 then 4,800/s)

| Run | 4,800/s result |
|---|---|
| S8, 5 runs | 3,865–4,279 ok/s; errors 10.8–19.4%; p95 6–12 s |
| S32, 4 runs | 4,784–4,790 ok/s; errors 0.12–0.25%; p95 6.5–8.1 s |
| S8, limiter latency signal off (2 runs) | errors 20.7% and 11.4%: **not the cause** |
| S8, limiter 1 s windows (2 runs) | errors 21.6% and 13.6%: **not the cause** |
| Isolate tags | each object had its own isolate apart from one pair: **not isolate sharing** |
| Generator drift | under 1 ms: **the generators are not the bottleneck** |
| Instrumentation on vs off (2 runs each) | the difference is below run-to-run noise |

Association, not yet shown to be causal:
- Event-loop stalls of up to 7 s happen only on objects receiving more than ~1k delivered calls/s (26–30% of wall time stalled at 1.8–2.1k/s).
- 49–63% of delivered calls were refusals.
- Each successful call took 1.8–3.0 attempts.
- Fill-first concentrates calls on the low-numbered objects.

### 2.3 Playground: free-tier throttle (`ops-per-sec 100`), 8 objects, budget 500, old code

| Offered | ok % | Goodput ≤500 ms | p50 | Timeouts | Attempts/call | MEP sockets |
|---|---|---|---|---|---|---|
| 50/s | 100% | 50/s | 70 ms | 0 | 1.01 | 9 |
| 100/s | 99.4% | 17/s | 1.8 s | 0.6% | 1.33 | 40 |
| 200/s | 68.5% | 7/s | 4.9 s | 30% | 2.52 | 31 |
| 400/s | 33.9% | 5/s | 5.0 s | 60% | 5.56 | 8 |
| 800/s | 17.4% | 5/s | 5.0 s | 33% | 11.37 | 8 |

The database stayed at ~88–97 data ops/s throughout, the throttle. Reading:
- **MEP kept its sockets low** (gate limit 1 per object), so the "no new sockets without saturation" behaviour held.
- **Overload became 10 s timeouts and retry amplification** instead of fast refusals.

### 2.4 Playground: capacity with 500 connections (`ops-per-sec 0`, `op-ms 200`), budget 500

The raw-driver ceiling through the same path (`raw.mjs`) is **2,179 ops/s at 450 connections** and 984 at 200. Both match Little's law exactly.

MEP on the old code:

| Run | 250/s | 1,000/s | 2,000/s | 3,000/s |
|---|---|---|---|---|
| Ramp r1 | 247 | 981 | 1,012 | 1,081 |
| Ramp r2 | 247 | 986 | 945 | 1,646 |
| Ramp r3 | 246 | 982 | 1,099 | 1,072 |
| 2,000/s only, cold start | — | — | 1,854 | — |

What the ramp runs show:
- The primary hit its hard limit of 500 connections.
- There were `ECONNRESET`s and up to 738 failed socket checkouts.
- Gate limits collapsed to 1 on some objects and stayed there.
- Half of the sockets sat idle.

## 3. Blockers found, the fix for each, before and after

Each fix changes MEP itself (`src/`) and has unit tests. The suite is 148/148.

### Blocker 1: a budget at the node's hard limit makes the limiter collapse. FIXED

**Mechanism:**
1. The node refuses new sockets, because other clients (monitors, replication, observers) hold some of its 500.
2. The driver clears its pool, so pending ops fail with network or pool-cleared errors and then server-selection errors.
3. Their long latencies enter the limiter's latency signal.
4. The limiter backs off ×0.7 per window down to 1, and does not recover.

**Single-factor tests at 2,000/s (ok/s):**

| Configuration | ok/s at 2,000/s |
|---|---|
| Baseline (3 runs) | 945–1,099 |
| Latency signal off | 1,630 |
| Budget 440, so headroom left (2 runs) | 1,708–1,732, with 0 connection errors |

**Fix:**
- `POOL_RESERVE_CONNECTIONS`: by default 5% of the budget (at least 4) is never leased.
- Connection-level errors (`isConnectionError`) no longer feed the latency signal.
- When the node refuses a socket, the object holds its ceiling at the sockets it has for 15 s (`Gate.holdAt`), then lifts the hold.

**After, same budget-500 ramp:**

| Run | 2,000/s | 3,000/s |
|---|---|---|
| Fix 1, r1 | 1,705 | 2,001 |
| Fix 1, r2 | 1,680 | 2,009 |
| Hold only, reserve 0 | 1,633 | 1,989 |

There were no timeouts and no collapse. At 3,000/s this is **92% of the raw driver ceiling** in ok completions (see §0).

### Blocker 2: overload turns into multi-second queueing. FIXED (with a knob)

**Mechanism:** a call in the wait phase queued in an object for its whole remaining deadline (10 s).

**Fix:** `queueMs` on the client is the longest one attempt may wait in an object's queue. It is enforced by the object as `maxQueueMs` on the wire. The default is min(1000, timeoutMs ÷ 4). A call refused this way never ran.

**Before and after (budget 500, 2 runs each):**

| | Before | `queueMs` 1,000 (default) | `queueMs` 200 |
|---|---|---|---|
| 2,000/s ok/s | 1,705 / 1,680 | 1,959 / 1,845 | 1,941 |
| 2,000/s goodput ≤500 ms | 981 / 1,155 | 1,468 / 1,221 | **1,851** |
| 2,000/s p95 | 3.1 s | 1.2–1.3 s | **0.49 s** |
| 3,000/s goodput ≤500 ms | 118 / 122 | 135 / 120 | **1,349** |
| 3,000/s p95 | 3.5 s | 2.35 s | **0.76 s** |

**Guidance:** set `queueMs` to roughly the SLO minus the typical operation time.

### Blocker 3: cold start queues for seconds. FIXED

**Mechanism:** the elastic limit started at 8 and grew ×1.5 per window. At 250/s with 200 ms ops this gave p95 1,289 ms cold against 300 ms warm, in the same run.

**Fix:** under pressure, the limit grows straight to the measured demand (in-flight + waiting, by Little's law), up to the object's fair share of the leasable budget. Beyond that it grows ×1.5.

**Before and after, interleaved A/B, 2 runs each, with `queueMs` 200:**

| | Off | On, uncapped (first try) | **On, capped at fair share (kept)** |
|---|---|---|---|
| Cold 1,000/s refused | 8.8–9.0% | 3.2–3.3% | **3.1–3.2%** |
| 2,000/s goodput | 1,834–1,891 | 1,339–1,568 (**regression**) | **1,895–1,909** |
| 3,000/s goodput | 1,356–1,438 | 1,315–1,374 | 1,376–1,428 |
| Cold 250/s p95 | ~1.2 s | 0.44 s | 0.44 s |

The uncapped version let the first objects take the node's last sockets, so it was rejected.

### Shared coordination: needed (A/B, budget 500, `queueMs` 200, 1 run)

| Offered | Coordinator on | Coordinator off |
|---|---|---|
| 1,000/s | 952 ok/s | 682 ok/s |
| 2,000/s | 1,948 ok/s | 712 ok/s |
| 3,000/s | 2,103 ok/s | 602 ok/s |

Without the coordinator, the static fallback split caps the pool at **175 of 500** connections.

## 4. Open blockers (not fixed; no claim made)

| # | Blocker | Evidence | Next step |
|---|---|---|---|
| O1 | **Throttled database: demand growth opens useless sockets.** Under the M0 throttle, the fixed code grew to 465 sockets (old code: 8), because a throttle adds no error and leaves most ops fast. The timeouts are gone (0%, p95 ~3 s against ~10 s), but goodput within the SLO is still poor: 4–22/s at the default `queueMs`, and 47–58/s at `queueMs` 200. | `m0-fixed-qdef`, `m0-fixed-q200` | Grow only when the last growth raised completions per second (a throughput gradient). One simple rule that also covers DB-side slowness. |
| O2 | **Retry amplification under overload:** 7.5–14 attempts per call at 400–800/s against the throttle, even after the fixes. | same runs | Cap attempts at 2 (one spill), then busy with Retry-After (see §5). |
| O3 | **Static fallback budget wastes 65%** (175 of 500). | coordinator A/B | `planConnections` must split the leasable budget evenly per object per node. |
| O4 | **Cloudflare per-object ceiling:** objects above ~1k delivered calls/s stall (Cloudflare E1), and fill-first concentrates load. | E1 | Spread load (§5), then the causal test from E1 (keep every object under 1k/s). Needs Cloudflare runs or the calibrated playground. |
| O5 | **The reserve is a guess:** 5% (25) was less than the ~30 connections other clients held on the local primary, so the node still hit 500 now and then (the hold absorbs it). | `fix3` runs | Let pool-0 read `serverStatus.connections.current` (allowed on M0) and lease at most current limit − others. |
| O6 | **Not yet measured on the real Atlas M0** with the fixed code. | — | `run.mjs --target atlas` on the free cluster (the free-tier quota only). |
| O7 | **Not yet built:** the Mongoose `setDriver` adapter (D12), the HTTP+BSON gateway with auth and scopes (gap 8), and the topology bootstrap (gap 6). | — | After the simplification (§5), so they are built on the smaller core. |
| O8 | The overloaded-spill for writes is still EXPERIMENTAL (Cloudflare does not document that an overloaded call never ran). | v3 E2 | Keep it for reads only; writes stay non-retryable unless idempotent. |

## 5. Version 3: simplify. Fewer mechanisms, each one proven

The 2.x data path stacks many controls that overlap. The benchmarks show the failures came from their
interactions, not from a missing feature:
- a latency limiter reading connection refusals;
- three different queue-time bounds;
- spill, wait-phase round-robin and retry budgets multiplying attempts;
- fill-first concentrating load.

The 3.0.0 rule: **one mechanism per job; anything without measured value goes.** Each removal is done as an A/B in the playground first.

| Job | 2.x today (overlapping) | 3.0 (one mechanism) | Evidence |
|---|---|---|---|
| How many ops an object runs at once | AIMD limiter: latency baseline, tolerance, slack, ×0.7 backoff, cooldown, burst, shrink, floor, minSamples | **Demand limit:** in-flight + waiting, capped by lease, refusal hold and fair share; grow only if completions/s rose (O1); shrink when idle | The latency signal caused blocker 1; turning it off did not hurt (Cloudflare E1, playground 1,630 vs ~1,000 ok/s); demand growth fixed blocker 3 |
| How long a call may wait | CoDel `targetDelayMs`, lane `maxWaitMs`, the request deadline | **`queueMs`** per call, nothing else | Blocker 2: `queueMs` alone gave 10× goodput at overload |
| Where a call goes, and retries | fill-first router, busy hints, ramp and busy ratios, spill phase, wait-phase round-robin, retry budget, `maxAttempts`, hedging | **Two choices by reported load, then at most one spill**, then busy with Retry-After | O2 (7–14 attempts per call), O4 (concentration) |
| Connection budget | elastic leases, wake reserve, static planner, cells | **Leases from pool-0 (kept)** + reserve + refusal hold; one fallback formula | Coordinator A/B (2.7× more ok/s); O3 |
| Overload signals | `isOverloadError` (8 cases), overloaded spill, circuit breaker | **Two classes:** connection refusal (hold) and "the database is slower / throttled" (stop growing) | Blocker 1, O1 |
| Read optimizations | SingleFlight consolidation, findById and insert micro-batching, hedged reads | **Keep consolidation** (safe, cheap); batching stays off by default; hedging off until measured | Not exercised by these benchmarks: keep only what is measured later |

Kept unchanged, because they are correct and out of the hot path:
- transactions and cursors bound to one object;
- idempotency keys for writes;
- the codecs;
- the protocol version check;
- `defineMongoObject`;
- the EGL handler-in-pool `createPoolHost`.

Expected result: fewer options to tune, fewer states that can interact, and less per-call work.

### 5.1 Dynamic, growable, configured (direction agreed 2026-12-11)

**Nothing capacity-related is hard-coded.** Every limit is either learned or set in a variable with a
documented default. MEP grows from zero to what the connection budget, the database and Cloudflare allow,
and no further.

| Variable (new or changed) | Default | What it bounds |
|---|---|---|
| `POOL_MAX_CONNECTIONS` | 0 (no budget) | Connections per node for the whole pool, the node's limit (M0: 500) |
| `POOL_RESERVE_CONNECTIONS` | 5%, at least 4 (**done**) | Never leased; kept for other clients |
| learned at run time | — | pool-0 reads `serverStatus.connections` (allowed on M0); leasable = min(budget − reserve, current limit − other clients) (O5) |
| `POOL_QUEUE_MS` (client `queueMs`) | min(1000, timeout ÷ 4) (**done** as a client option) | Queue time per attempt; set it to the SLO minus the operation time |
| `POOL_OBJECT_MAX_RPS` | 800 | Cloudflare's per-object soft limit (~1,000 req/s, documented); above it the router spreads load before the object stalls (O4) |
| `POOL_RPC_RETRIES` / `POOL_RPC_RETRY_MS` | 1 / 2000 | Cloudflare's automatic DO retries per stub (`getByName(name, { retry })`; default 4 / 10 s), so the observed attempt amplification is bounded and known (gap 4) |
| `POOL_MAX_CONNECTING` | 2 | Sockets one object opens at once (Cloudflare counts `connect()` toward 6 per invocation) |
| `POOL_SIZE` / `POOL_CELLS` | as today | Ceiling on objects; objects still wake only under load |

### 5.2 Pool-0's SQLite as the central state, off the data path

Pool-0 already keeps the leases in its Durable Object SQLite. In 3.0 that same SQLite becomes the single
source of truth for everything shared, and nothing a request waits on is read from it:

| Table | Holds | Used for |
|---|---|---|
| `leases` | object, epoch, granted, held, expires | The connection budget; the **epoch** fences a reclaimed object, which must not open sockets on a stale epoch (gap 2) |
| `nodes` | node, limit, current, others, sampled at | The learned budget (O5) |
| `load` | object, calls/s, in-flight, refused/s, updated at | Routing hints: two choices by load, spreading before `POOL_OBJECT_MAX_RPS` (O4) |
| `topology` | version, objects, cells, expires | Cold Worker bootstrap and incremental updates (gap 6): replies carry the version, and a stale isolate refreshes in the background |

Everything travels on the existing 1 s beats and on replies: one SQLite transaction per beat (O(objects)),
and nothing on the request path. If pool-0 is unreachable, objects keep their last lease until it expires,
then fall back to the even static share (O3). No request ever waits for coordination.

## 6. The 12 review-3 gaps: status

| # | Gap | Status |
|---|---|---|
| 1 | Connection-creation rate (C2) | Best-effort objective (`maxConnecting` caps concurrency, not rate). Unchanged. |
| 2 | Reclaiming leases | Open: needs epoch fencing. The refusal hold is a safety net, not reclamation. |
| 3 | E2 can't prove a platform guarantee | Accepted: ambiguous writes stay non-retryable (O8). |
| 4 | Observed vs configured retry amplification | Observed is now reported per run (attempts per call); the configured bound is (1 + runtime retries) × attempts. |
| 5 | Client-side operation timeouts | Answered: drivers 7.8 and 7.10 ignore `timeoutMS`. MEP composes per-phase timeouts; `queueMs` is the queue phase. |
| 6 | Topology bootstrap | Open (O7). |
| 7 | Residual labels | Done. |
| 8 | HTTP gateway scopes | Open (O7). |
| 9 | Comparable units | Done in the playground: offered, ok/s over wall, goodput within SLO, refusals, timeouts, D at the database, all per step. |
| 10 | Operating modes | Partly measured: cold vs warm (blocker 3), idle scale-down (sockets drain 30–40 s after load stops). |
| 11 | Mongoose via `setDriver` | Open (O7). |
| 12 | Targeted experiments before the full factorial | Followed throughout: single-factor tests, 2–3 runs each, interleaved A/B. |

## 7. Post-session code audit & finalized Revision 3 plan (2026-12-11)

A full source-level audit of `mep-3` (`src/`, `bench/playground/`, raw `results/*.json`), `EGL/Backend`, and
`mongoose@9.12.3` unified the architecture in [v3.md](v3.md) (Revision 3 at the time; superseded by **Revision 4**) and pinpointed
the exact mechanisms behind `O1`–`O5` and `O8`:

1. **Why `fix3` still hit 500 primary connections (`O5` / `B1`):** `readPoolConfig` subtracted
   `POOL_RESERVE_CONNECTIONS` (`500 → 475`) into `config.cellConnections`, **but `CoordinatorTable`
   (`src/db/coordinator.ts:165`) still called `connectionBudget(env)` (`500`)**, leaving `pool.budget = 500`
   in `fix3-q200-r1`. Revision 3 wires `config.cellConnections` **and** tightens dynamically from `pool-0`'s
   off-path `serverStatus.connections` sampling.
2. **Causal root cause of Cloudflare E1 (`O4` / `B2`):** `object.ts:864,948` reported `active: rt.host.active,
   limit: rt.host.limit` (`64`), hiding both `gate.admission.limit` and per-object RPS. On 5 ms ops at
   1,600 req/s, `inFlight = 8` (`8/64 = 12.5% < rampRatio 0.60`), so fill-first never shifted traffic off
   `pool-0` until `pool-0` exceeded 1,800 req/s and stalled its event loop. Revision 3 reports true gate
   saturation plus smoothed `rps` (`max(concRatio, rps / POOL_OBJECT_MAX_RPS)`).
3. **Why `O1` jumped to 465 sockets on Window 1 (`B3`):** `AdaptiveLimit` evaluated after `minSamples = 20`
   (~50 ms at 800/s) and leaped `8 → 55` (`fairShare`) on a 4 ms arrival burst *before* a throughput gradient
   had a prior step to compare. Revision 3 pairs **Drain-Horizon Little's Law** (`ceil((inFlight + waiting) *
   p50 / max(p50, 80ms))`) with a **250 ms Probe-before-Jump Throughput Gradient**.
4. **Why `O2` printed `14.36` attempts/call (`B4`):** `trace.calls` (`client.ts:590`) incremented only on
   `reply.ok`, so `run.mjs:188` divided all `32,411` attempts (`16,000` offered calls) by `2,257` accepted
   calls (`14.36` RPCs/accepted op; true `attempts / offered` was **`2.03×`**). The remaining `2.03×` came
   from the `wait` branch bypassing `st.router.allowRetry()` and making 2 sequential `queueMs` waits when all
   objects were busy. Revision 3 caps total attempts at `≤ 2` (`1` when all busy, `≤ 1.05×` amplification)
   and reports both `attemptsPerOffered` and `attemptsPerAccepted`.
5. **Why static fallback capped at 175 / 500 (`O3` / `B5`):** `planConnections` assumed `deployOverlap: true`
   (`2×` pool copies, impossible for single-instance DOs) and subtracted `2 × replicaSetMembers = 6`
   monitoring sockets from a per-node budget (where `poll` monitoring uses `1` socket/node). Revision 3 adds
   `planStaticShare` (`99%+` fallback utilization).

See **[v3.md](v3.md)** for the complete subtraction list (~900 LOC removed), `D1`–`D10` specifications, the
18-scenario failure caveats matrix (`F1`–`F18`), Mongoose `9.12.3` `setDriver` traps (`T1`–`T3`), scoped
HTTP+BSON gateway design, and the 6-phase implementation & A/B verification plan.

# Architecture

This page explains how mongo-edge-pool is built, the rules it never breaks, and the trade-offs it
makes. Read it before you change the pool, or when you need to reason about its behavior under load.

## Coordination layers

MEP coordinates work in two layers, both in your own Cloudflare account. Neither calls a central
service on the request path.

```txt
Your Worker (stateless, many isolates)          Your Durable Objects (one per pool slot)
──────────────────────────────────────          ───────────────────────────────────────────
createPool(env.POOL, config).fetch(request)  ─►  createPoolHost({ open, close }).serve(request, handler)
  · orders the objects: pool-0 first             · owns the MongoClient: the warm connection
  · skips objects with a fresh busy hint         · counts work, refuses at maxInFlight (503)
  · retries a refused request once               · runs your handler with the open client
  · removes MEP's internal headers               · closes the client after idleMs, then sleeps
                                                         │
Optional third layer:                                    ▼
coordinator Durable Object ◄── lease, ~once per TTL ── each pool object ──► MongoDB
  (a global budget across every object)
```

| Layer | Runs in | Knows | Decides | Cost per request |
|---|---|---|---|---|
| Routing | Your Worker, one router per isolate | Busy hints it learned from responses, for about 2 seconds | Which object to try first, and whether to retry | O(size) to order the objects, plus at most `maxAttempts` calls |
| Admission and connection | Your Durable Object, one host per object | Exactly how much work it is running | Whether a request runs or is refused, and when to close the connection | O(1) |
| Global budget (optional) | A coordinator Durable Object | Every object's lease | How many operations each object may run | None: an object renews its lease about once per TTL |

The Worker layer can be wrong for a moment, because its hints are a few seconds old. The Durable
Object layer is always right, because it counts its own work. That is why a stale hint costs at most
one refused attempt, never an overloaded object.

## Components

| Component | Runs in | Responsibility |
|---|---|---|
| `createPool` | Your Worker | Picks a pool object for each request, retries on the next object when one refuses, and removes the pool's internal headers from the response. |
| Overflow router | Your Worker, one per isolate | Remembers which objects recently reported they were busy, and for how long to skip them. |
| `createPoolHost` | Your Durable Object, one per object instance | Owns the database client, admits or refuses each request, counts work in flight, and closes the client when the object is idle. |
| Idle shutdown | Inside the host | Arms a timer when the last piece of work ends, cancels it when new work arrives, and closes the client when it fires. |
| Connection | Inside the host | Opens the client once, even when many requests ask at the same time, and does not cache a failed open. |

The Worker side holds no shared state. Each Worker isolate learns about busy objects only from the
responses it receives. The Durable Object side always makes the final decision about whether a
request runs.

## Request flow

1. The Worker calls `pool.fetch(request)`.
2. The router lists the pool objects in order: `pool-0`, `pool-1`, and so on. It moves objects with a
   fresh busy hint to the end of the list.
3. The Worker sends the request to the first object in the list.
4. The object's host checks its in-flight count against `maxInFlight`:
   - If there is room, it counts the request, runs your handler with the open client, and adds
     `x-edge-pool-load: active/limit` to the response.
   - If it is full, it returns `503` with `x-edge-pool-busy: 1` **before your handler runs**.
5. The router records the load from the response. A load at or above `busyRatio`, or a refusal,
   becomes a busy hint that lasts `hintTtlMs`.
6. If the object refused and attempts remain (`maxAttempts`), the Worker sends the same request to
   the next object in the list.
7. The Worker removes the `x-edge-pool-*` headers and adds `Server-Timing` entries.

## Invariants

These rules hold in every code path. Tests cover each one.

**A refusal happens before any work.** The host decides admission before it calls your handler, so a
refused request has had no effect on the database. This is what makes it safe to retry a write on
the next object.

**One client per object, never per isolate.** Create the host as a field of your Durable Object
class, never at module scope. Several Durable Objects can share an isolate, but Cloudflare ties
sockets to the object that opened them: an object that used another object's client would fail with
"Cannot perform I/O on behalf of a different Durable Object". MEP's end-to-end test runs in workerd
to keep this true.

**No work runs on a closing client.** While an idle close is in progress, `ready()` makes new
requests wait. When the close finishes, the next request opens a new client.

**Nothing keeps a sleeping object awake.** After an idle close, the host leaves no open sockets and
no pending timers, so Cloudflare can hibernate the object.

**Configuration never throws.** `readPoolConfig` replaces an invalid value with its default and
reports it in `warnings`. A typo in a variable cannot stop your Worker.

## Why objects wake in order

A pool could spread requests evenly over every object. mongo-edge-pool fills `pool-0` first instead,
for three reasons:

- **Cost.** An awake object is billed for its duration. Filling one object before waking the next
  keeps the number of awake objects as low as the traffic allows.
- **Warm connections.** One busy object reuses its connections far more than four quiet objects.
- **Scale to zero.** Objects at the end of the list receive no traffic once the load drops, so their
  idle timers fire and they go back to sleep.

## Trade-offs

| Choice | What you gain | What it costs |
|---|---|---|
| Busy hints per isolate | No coordination, no extra requests, no shared state. | A new isolate can send one request to a busy object before it learns. That request is refused and retried, never lost. |
| Admission in the object | Exact limits, and retries are safe. | A refused attempt adds one round trip between the Worker and the object. |
| Ordered wake-up | Fewer awake objects and warmer connections. | `pool-0` carries more load than the others. Raise `maxInFlight` if `pool-0` refuses too often. |
| Idle close | Objects sleep and stop costing money. | The first request after a close pays for a new connection. |
| One thread per object | No locks inside the object. | CPU-heavy handlers delay every request on that object. Keep handlers I/O bound. |

## Location

A Durable Object stays where it was first created. Every query travels from the object to your
database, so the distance between them matters more than the distance to the user. Set `location`
(or `POOL_LOCATION`) to the
[location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/) closest
to your cluster before the objects are first created. To move existing objects, change `prefix` so
that new objects are created with new names.

## Related

- [Sizing and cost](sizing-and-cost.md)
- [Operations](operations.md)
- [Admission control](admission.md)

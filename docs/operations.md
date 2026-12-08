---
title: "Run MongoDB on Workers in production: operations"
navTitle: Operations
---

# Operations

This page covers deploys, warming the pool before a traffic spike, monitoring, and troubleshooting.

## Deploys

When you deploy, Cloudflare restarts each Durable Object with the new code. Objects that are busy can
keep serving the previous version for a few minutes. During that time, both versions run at once.

- Keep request and response formats compatible across one deploy.
- Count connections for two copies of the pool when you check your cluster's limit. See
  [Sizing and cost](sizing-and-cost.md).
- Do not run migrations or build indexes when an object wakes. Run them in a separate deploy step.

## Warm the pool before a spike

The first request to a sleeping object pays for a new connection. Before a known spike, such as a
launch or a scheduled event, wake every object and open its connection:

```js
export default {
  async scheduled(event, env) {
    const pool = createPool(env.POOL, readPoolConfig(env));
    const results = await pool.warm('https://pool/health');
    console.log(JSON.stringify(results));
  },
};
```

`warm()` sends one request to each pool object and returns the status and time for each.
`host.serve()` opens the client before it runs your handler, so a cheap route such as `/health` is
enough. The objects go back to sleep after `idleMs` if no traffic arrives.

## Monitor

### Server-Timing

Every response carries `Server-Timing` entries. Read them in your browser's developer tools, or log
them from the Worker.

| Entry | What to watch |
|---|---|
| `edge;desc="pool-N"` | Which object served the request. Traffic spreading to high numbers means the pool is near its capacity. |
| `overflow;desc="N"` | The request was refused and retried. A few are normal during spikes. A steady rate means the pool is too small. |
| `object;dur;desc="COLO"` | Time inside the object, and where it runs. A high value with a distant location means the object is far from your cluster. |
| `queue;dur` | Time spent waiting for an idle close to finish. It should be close to zero. |

### Host events and stats

`onEvent` reports idle closes and failed closes:

```js
createPoolHost({
  // ...
  onEvent: (event) => {
    if (event.type === 'close-failed') console.error('pool close failed', event.error);
  },
});
```

`host.stats()` returns the in-flight count, the limit, whether a close is scheduled or running, and
how many times the client was opened and closed. Expose it on an internal route to see one object's
state. The [example Worker](../examples/worker-mongodb) serves it at `/admin/stats`.

### Logs

Use [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) to
keep the logs from your Worker and pool objects, and query them in the Cloudflare dashboard.

## Troubleshooting

| Symptom | Likely cause | What to do |
|---|---|---|
| Callers receive `503` with `POOL_BUSY` | Every object you tried was full. | Raise `POOL_MAX_INFLIGHT` or `POOL_SIZE`, or raise `POOL_OVERFLOW_ATTEMPTS` so a request tries more objects. |
| `object;dur` is high for every request | The objects run far from your cluster. | Set `POOL_LOCATION` to the region closest to your cluster. Existing objects keep their location, so also change the pool's `prefix`. |
| Objects never go to sleep | Something keeps the object in memory: an interval timer, a change stream, or `minPoolSize` above `0`. | Remove the timer or stream, or run it on a separate named object. Keep `minPoolSize` at `0`. |
| The first request after a quiet period is slow | The object was asleep and had to connect again. | This is expected. Raise `POOL_IDLE_MS` to keep objects awake longer, or call `warm()` before known spikes. |
| `MongoServerSelectionError` in logs | The object cannot reach the cluster. | Check the connection string, and allow Cloudflare's egress addresses in your cluster's network access list. |
| Too many connections on the cluster | The pool's maximum is above your tier's limit, or a deploy doubled it. | Lower `POOL_SIZE` or `maxPoolSize`. See [Sizing and cost](sizing-and-cost.md). |
| `readPoolConfig` returned `warnings` | A variable is outside its allowed range or is not a number. | Fix the variable. The pool uses the default until then. |

## Related

- [Architecture](architecture.md)
- [Sizing and cost](sizing-and-cost.md)

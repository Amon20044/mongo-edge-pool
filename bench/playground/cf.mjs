// Durable Object RPC fabric for the playground: one worker thread per object, MessagePorts between
// threads, real structured clone, one-way latency each way, Cloudflare-shaped overload errors.
//
// Queue model (undocumented by Cloudflare, see constraints.mjs OVERLOAD): a call is delivered to the
// object after its one-way latency; if the object already has `maxQueued` calls delivered but not yet
// started, the caller gets "Durable Object is overloaded. Too many requests queued." (never retried
// by the runtime). A call that waits longer than `maxQueueAgeMs` between delivery and start is refused
// with "Requests queued for too long.". "Started" means the object's thread picked the message up,
// which is what an object's event loop does in workerd too.

export const epoch = () => performance.timeOrigin + performance.now();

const PRIMITIVE = new Set(['string', 'number', 'boolean', 'undefined', 'bigint']);
/** What survives Cloudflare's RPC error serialization: name, message, serializable own props. */
export function errorShape(error, remote) {
  const e = error instanceof Error ? error : new Error(String(error));
  const props = {};
  for (const [k, v] of Object.entries(e)) if (PRIMITIVE.has(typeof v) || v === null) props[k] = v;
  if (remote) props.remote = true;
  return { name: e.name, message: e.message, props };
}
export function toError(shape) {
  const e = Object.assign(new Error(shape.message), shape.props);
  e.name = shape.name;
  return e;
}
const overloaded = (why) => ({ name: 'Error', message: `Durable Object is overloaded. ${why}`, props: { overloaded: true, retryable: false } });

/**
 * The calling side, for one thread. `targets`: Map name → { port, k }. Returns call(name, method, args, oneWay)
 * where oneWay() samples a one-way latency in ms for this caller's colo.
 */
export function makeCaller(targets, counters, overload, tally = null) {
  const pending = new Map();
  let seq = 0;
  for (const { port } of targets.values()) {
    port.on('message', (m) => {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      const settle = () => (m.err ? p.reject(toError(m.err)) : p.resolve(m.value));
      const wait = m.at + p.back - epoch();
      if (wait > 0.05) setTimeout(settle, wait);
      else settle();
    });
    port.unref?.();
  }
  return function call(name, method, args, oneWay) {
    const t = targets.get(name);
    if (!t) return Promise.reject(new Error(`playground: no object named ${name}`));
    return new Promise((resolve, reject) => {
      const back = oneWay();
      setTimeout(() => {
        const depth = Atomics.load(counters, 2 * t.k) - Atomics.load(counters, 2 * t.k + 1);
        if (depth >= overload.maxQueued) {
          if (tally) tally.overloadedQueued++;
          setTimeout(() => reject(toError(overloaded('Too many requests queued.'))), back);
          return;
        }
        const id = ++seq;
        pending.set(id, { resolve, reject, back });
        Atomics.add(counters, 2 * t.k, 1);
        try {
          t.port.postMessage({ id, m: method, a: args, at: epoch() });
        } catch (error) {
          Atomics.add(counters, 2 * t.k + 1, 1);
          pending.delete(id);
          reject(error); // DataCloneError: Cloudflare rejects unserializable arguments at the caller too
        }
      }, oneWay());
    });
  };
}

/** A DurableObjectNamespace over `call`, as seen from one colo. */
export function namespace(call, oneWay) {
  const stubs = new Map();
  const idFromName = (name) => ({ name, equals: (o) => o?.name === name, toString: () => name });
  const stub = (name) => {
    let s = stubs.get(name);
    if (!s) {
      s = new Proxy({}, { get: (_, m) => (m === 'then' || typeof m === 'symbol' ? undefined : (...a) => call(name, m, a, oneWay)) });
      stubs.set(name, s);
    }
    return s;
  };
  return { idFromName, get: (id) => stub(id.name), getByName: (name) => stub(name) };
}

/** The object side: serve calls on every inbound port. `extras` answers playground-only methods (__*). */
export function serve(obj, ports, counters, k, overload, extras = {}, tally = null, rpcCpuUs = 0) {
  for (const port of ports) {
    port.on('message', async (m) => {
      Atomics.add(counters, 2 * k + 1, 1);
      // Calibrated per-call runtime cost (deserialize + dispatch in workerd), burned on the object's thread.
      if (rpcCpuUs > 0 && !m.m.startsWith('__')) { const until = performance.now() + rpcCpuUs / 1000; while (performance.now() < until); }
      let reply;
      if (epoch() - m.at > overload.maxQueueAgeMs) {
        if (tally) tally.overloadedAge++;
        reply = { id: m.id, err: overloaded('Requests queued for too long.') };
      } else {
        try {
          const fn = m.m.startsWith('__') ? extras[m.m] : obj[m.m];
          if (typeof fn !== 'function') throw new TypeError(`The RPC receiver does not implement the method "${m.m}".`);
          reply = { id: m.id, value: await fn.apply(m.m.startsWith('__') ? extras : obj, m.a) };
        } catch (error) {
          reply = { id: m.id, err: errorShape(error, true) };
        }
      }
      reply.at = epoch();
      try {
        port.postMessage(reply);
      } catch (error) {
        port.postMessage({ id: m.id, err: errorShape(error, true), at: epoch() });
      }
    });
  }
}

/** One-way latency sampler for a region from constraints.REGIONS (uniform jitter, never negative). */
export const sampler = (r) => () => Math.max(0, r.toObjectMs + (Math.random() * 2 - 1) * r.jitterMs);

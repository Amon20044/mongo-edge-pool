// Test helpers: manual timers and a fake Durable Object namespace.

/** Timers the test fires when it wants. */
export function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimer: (fn, ms) => {
      seq += 1;
      pending.set(seq, { fn, ms });
      return seq;
    },
    clearTimer: (id) => pending.delete(id),
    pending,
    async fireAll() {
      const due = [...pending.values()];
      pending.clear();
      for (const t of due) await t.fn();
    },
  };
}

/** A Durable Object namespace whose objects run `handle(name, request)`. Records every call. */
export function fakeNamespace(handle) {
  const calls = [];
  const gets = [];
  return {
    calls,
    gets,
    idFromName: (name) => ({ name }),
    get(id, options) {
      gets.push({ name: id.name, options });
      return {
        async fetch(request) {
          calls.push({ name: id.name, method: request.method, url: request.url, body: request.method === 'GET' ? null : await request.clone().text() });
          return handle(id.name, request);
        },
      };
    },
  };
}

export const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * A seeded pseudo-random generator (mulberry32), so randomized tests reproduce exactly.
 * Set SEED=<n> to replay a failure; every test prints its seed when it fails.
 */
export function rng(seed = Number(process.env.SEED ?? 0x5eed)) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    seed,
    next,
    /** Integer in [lo, hi]. */
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: (list) => list[Math.floor(next() * list.length)],
    bool: (p = 0.5) => next() < p,
  };
}

/** A manual clock for deterministic time. */
export function manualClock(start = 0) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms), set: (ms) => (t = ms) };
}

/**
 * A coordinator namespace in memory: one coordinator object per name, every call through
 * structuredClone like Workers RPC. Pass `define` = defineMongoCoordinator from the build.
 */
export function coordinatorNamespace(define, options = {}, env = {}) {
  const Coordinator = define({ base: class {}, ...options });
  const instances = new Map();
  const calls = [];
  const storage = () => {
    const m = new Map();
    return { get: async (k) => structuredClone(m.get(k)), put: async (k, v) => void m.set(k, structuredClone(v)) };
  };
  return {
    instances,
    calls,
    down: false,
    idFromName: (name) => name,
    get(id) {
      if (!instances.has(id)) instances.set(id, new Coordinator({ storage: storage() }, env));
      const obj = instances.get(id);
      const ns = this;
      return new Proxy(
        {},
        {
          get: (_, method) =>
            method === 'then'
              ? undefined
              : async (...args) => {
                  calls.push({ id, method });
                  if (ns.down) throw new Error('coordinator unreachable');
                  return structuredClone(await obj[method](...structuredClone(args)));
                },
        }
      );
    },
  };
}

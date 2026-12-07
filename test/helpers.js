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

// Scale to zero: close MongoDB when the object has had no work for a while, so the Durable Object
// can hibernate and stops being billed.
//
// Cloudflare bills a Durable Object for wall-clock time "while it is actively running or is idle in
// memory but unable to hibernate", and an open outbound connection or a pending timer keeps it from
// hibernating. An open MongoDB pool (its sockets, its monitoring heartbeats) therefore keeps an object
// awake and billed around the clock, even with no users. This tracker counts the work in progress and,
// once nothing has run for `idleMs`, calls `close`. Every operation is then finished, no timer is
// left, and the object can hibernate. The next request reconnects.
//
//   begin() / end()   around every unit of work (always paired: prefer run())
//   ready()           resolves once a close in progress has finished; work starts after it, so a
//                     request never runs on a connection that is being torn down
//
// Keep one tracker per isolate, next to the connection it closes: several objects can share an
// isolate, and a close must never cut another object's work.

/**
 * @param {object} options
 * @param {number} options.idleMs                   quiet time before closing
 * @param {() => Promise<void>} options.close       closes what keeps the object awake
 * @param {number} [options.jitterRatio=0.2]        up to +20%, so objects woken together close apart
 * @param {(error: unknown) => void} [options.onError]
 * @param {(fn: () => void, ms: number) => unknown} [options.setTimer]   (tests)
 * @param {(handle: unknown) => void} [options.clearTimer]               (tests)
 * @param {() => number} [options.random]                                (tests)
 */
export function createIdleShutdown({ idleMs, close, jitterRatio = 0.2, onError = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random }) {
  if (!(idleMs > 0)) throw new RangeError('idleMs must be positive');
  if (typeof close !== 'function') throw new TypeError('close must be a function');
  let active = 0;
  let timer = null;
  let closing = null;
  let closes = 0;

  function cancel() {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  }

  function arm() {
    cancel();
    timer = setTimer(fire, Math.round(idleMs * (1 + jitterRatio * random())));
  }

  async function fire() {
    timer = null;
    if (active > 0 || closing) return;
    closing = (async () => {
      try {
        await close();
        closes += 1;
      } catch (error) {
        onError(error);
      }
    })();
    try {
      await closing;
    } finally {
      closing = null;
    }
  }

  const tracker = {
    /** Resolves once no close is in progress. */
    async ready() {
      while (closing) await closing;
    },
    begin() {
      active += 1;
      cancel();
    },
    end() {
      active = Math.max(0, active - 1);
      if (active === 0) arm();
    },
    /** Runs fn as one unit of work: waits for a close in progress, then counts fn until it settles. */
    async run(fn) {
      await tracker.ready();
      tracker.begin();
      try {
        return await fn();
      } finally {
        tracker.end();
      }
    },
    get active() {
      return active;
    },
    stats() {
      return { active, armed: timer !== null, closing: closing !== null, closes };
    },
  };
  return tracker;
}

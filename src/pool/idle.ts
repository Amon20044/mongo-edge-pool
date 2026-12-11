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
// Algorithm: a reference count plus one debounced timer, re-armed when the count returns to zero.
// The delay gets up to +jitterRatio random jitter so objects woken together close apart. Every
// operation is O(1) time and the tracker is O(1) memory.
//
// Keep one tracker per Durable Object instance, next to the connection it closes.

export interface IdleShutdownOptions {
  /** Quiet time before closing. */
  idleMs: number;
  /** Closes what keeps the object awake. */
  close: () => Promise<void>;
  /** Up to +20% by default, so objects woken together close apart. */
  jitterRatio?: number | undefined;
  onError?: ((error: unknown) => void) | undefined;
  /** Tests. */
  setTimer?: ((fn: () => unknown, ms: number) => unknown) | undefined;
  /** Tests. */
  clearTimer?: ((handle: unknown) => void) | undefined;
  /** Tests. */
  random?: (() => number) | undefined;
}

export interface IdleShutdownStats {
  active: number;
  armed: boolean;
  closing: boolean;
  closes: number;
}

export interface IdleShutdown {
  /** Resolves once no close is in progress. */
  ready(): Promise<void>;
  begin(): void;
  end(): void;
  /** Runs fn as one unit of work: waits for a close in progress, then counts fn until it settles. */
  run<R>(fn: () => Promise<R>): Promise<R>;
  readonly active: number;
  stats(): IdleShutdownStats;
}

export function createIdleShutdown({
  idleMs,
  close,
  jitterRatio = 0.2,
  onError = () => {},
  setTimer = setTimeout,
  clearTimer = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  random = Math.random,
}: IdleShutdownOptions): IdleShutdown {
  if (!(idleMs > 0)) throw new RangeError('idleMs must be positive');
  if (typeof close !== 'function') throw new TypeError('close must be a function');
  let active = 0;
  let timer: unknown = null;
  let closing: Promise<void> | null = null;
  let closes = 0;

  function cancel(): void {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  }

  function arm(): void {
    cancel();
    timer = setTimer(fire, Math.round(idleMs * (1 + jitterRatio * random())));
    (timer as { unref?: () => void } | null)?.unref?.(); // B7: never keeps a Node process alive
  }

  async function fire(): Promise<void> {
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

  const tracker: IdleShutdown = {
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
    async run<R>(fn: () => Promise<R>): Promise<R> {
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

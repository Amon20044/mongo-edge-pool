/**
 * Routing work to a small, fixed set of database executors (Durable Objects that each own one
 * MongoDB client), so connections stay bounded however many Workers scale out:
 *
 * - Rendezvous (highest random weight) hashing: a key always goes to the same healthy executor, and
 *   when one is marked down only its keys move (to their next choice). O(K) per lookup for K
 *   executors, no ring to keep.
 * - Unkeyed work uses the "power of two choices": two random healthy executors, the less loaded one
 *   wins, found by sampling in expected O(1). Near-optimal balance (max load O(log log K) above average instead of O(log K / log log K)
 *   for one random choice) with O(1) state per executor.
 * - A circuit breaker per executor: after `failureThreshold` consecutive failures it opens for
 *   `openMs`, then lets one trial request through (half open); a success closes it. O(1).
 */

/** 32-bit FNV-1a hash of a string. O(length). */
export function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A 32-bit mix of two hashes (so each executor ranks keys independently). O(1). */
function mix(a: number, b: number): number {
  let h = (a ^ Math.imul(b, 0x9e3779b1)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export type BreakerState = 'closed' | 'open' | 'half-open';

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the breaker. Default 5. */
  failureThreshold?: number | undefined;
  /** How long it stays open before a trial request, in ms. Default 10000. */
  openMs?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export class CircuitBreaker {
  private readonly failureThreshold: number;
  private readonly openMs: number;
  private readonly now: () => number;
  private failures = 0;
  private openedAt: number | null = null;
  private trial = false;

  constructor({ failureThreshold = 5, openMs = 10000, now = () => Date.now() }: CircuitBreakerOptions = {}) {
    this.failureThreshold = failureThreshold;
    this.openMs = openMs;
    this.now = now;
  }

  get state(): BreakerState {
    if (this.openedAt == null) return 'closed';
    return this.now() - this.openedAt >= this.openMs ? 'half-open' : 'open';
  }

  /** May a request go through now? In half-open, exactly one trial at a time. */
  allow(): boolean {
    const s = this.state;
    if (s === 'closed') return true;
    if (s === 'half-open' && !this.trial) {
      this.trial = true;
      return true;
    }
    return false;
  }

  success(): void {
    this.failures = 0;
    this.openedAt = null;
    this.trial = false;
  }

  failure(): void {
    this.failures += 1;
    this.trial = false;
    if (this.state === 'half-open' || this.failures >= this.failureThreshold) this.openedAt = this.now();
  }
}

export interface ExecutorRouterOptions {
  executors: readonly string[];
  breaker?: Omit<CircuitBreakerOptions, 'now'> | undefined;
  /** Random source (tests). */
  random?: (() => number) | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

interface Executor {
  id: string;
  seed: number;
  load: number;
  breaker: CircuitBreaker;
}

export class ExecutorRouter {
  private readonly random: () => number;
  private readonly executors: Executor[];

  constructor({ executors, breaker = {}, random = Math.random, now = () => Date.now() }: ExecutorRouterOptions) {
    if (!executors?.length) throw new Error('at least one executor');
    this.random = random;
    this.executors = executors.map((id) => ({ id, seed: fnv1a(String(id)), load: 0, breaker: new CircuitBreaker({ ...breaker, now }) }));
  }

  private healthy(): Executor[] {
    return this.executors.filter((e) => e.breaker.state !== 'open');
  }

  /** The executor for a key: the same key goes to the same executor while it is healthy. O(K). */
  forKey(key: string): string {
    const kh = fnv1a(String(key));
    let best: Executor | null = null;
    let bestScore = -1;
    for (const e of this.executors) {
      if (e.breaker.state === 'open') continue;
      const score = mix(kh, e.seed);
      if (score > bestScore) {
        best = e;
        bestScore = score;
      }
    }
    return (best ?? (this.executors[kh % this.executors.length] as Executor)).id;
  }

  /**
   * The executor for unkeyed work: the less loaded of two random healthy ones (power of two choices).
   *
   * Expected O(1): it samples executors at random and skips open breakers, retrying a few times.
   * Only when most breakers are open does it fall back to listing the healthy ones, O(K).
   */
  pick(): string {
    const all = this.executors;
    if (all.length === 1) return (all[0] as Executor).id;
    const a = this.sampleHealthy(-1);
    if (a < 0) return this.pickSlow();
    let b = this.sampleHealthy(a);
    if (b < 0) b = a;
    const ea = all[a] as Executor;
    const eb = all[b] as Executor;
    return (ea.load <= eb.load ? ea : eb).id;
  }

  /** A random healthy index other than `not`, or -1 after a few misses. Expected O(1). */
  private sampleHealthy(not: number): number {
    const n = this.executors.length;
    for (let tries = 0; tries < 8; tries += 1) {
      const i = Math.floor(this.random() * n);
      if (i !== not && (this.executors[i] as Executor).breaker.state !== 'open') return i;
    }
    return -1;
  }

  /** The exact power-of-two choice over the healthy list (or every executor if none is healthy). O(K). */
  private pickSlow(): string {
    const pool = this.healthy();
    const list = pool.length ? pool : this.executors;
    if (list.length === 1) return (list[0] as Executor).id;
    const ai = Math.floor(this.random() * list.length);
    let bi = Math.floor(this.random() * list.length);
    if (bi === ai) bi = (ai + 1) % list.length;
    const a = list[ai] as Executor;
    const b = list[bi] as Executor;
    return (a.load <= b.load ? a : b).id;
  }

  private get(id: string): Executor {
    const e = this.executors.find((x) => x.id === id);
    if (!e) throw new Error(`unknown executor ${id}`);
    return e;
  }

  /** Runs fn(executorId) against the chosen executor, tracking its load and health. */
  async run<R>(fn: (executorId: string) => Promise<R>, { key = null }: { key?: string | null | undefined } = {}): Promise<R> {
    const id = key == null ? this.pick() : this.forKey(key);
    const e = this.get(id);
    if (!e.breaker.allow()) {
      const err = new Error(`executor ${id} is unavailable (circuit open)`);
      err.name = 'ExecutorUnavailable';
      throw err;
    }
    e.load += 1;
    try {
      const out = await fn(id);
      e.breaker.success();
      return out;
    } catch (error) {
      e.breaker.failure();
      throw error;
    } finally {
      e.load -= 1;
    }
  }
}

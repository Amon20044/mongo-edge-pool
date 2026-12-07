/**
 * A weighted counting semaphore with a strict first-in, first-out queue, timeouts and abort.
 *
 * The simplest admission control: at most `permits` units of work at once; the rest wait in arrival
 * order. Use {@link PriorityAdmission} instead when some work must go first.
 *
 *   acquire  O(1) when a permit is free, amortized O(1) to queue
 *   release  amortized O(1) per waiter it starts
 *   memory   O(W) for W waiters
 *
 * Head-of-line rule: a large request at the front is not overtaken by smaller ones behind it, so
 * large requests cannot starve (fairness over utilization).
 */
import { Fifo } from '../core/fifo.js';
import { OverloadError } from './admission.js';

export interface SemaphoreAcquireOptions {
  /** Permits this work takes. Default 1. */
  weight?: number | undefined;
  /** Longest wait, in ms. Default: no limit. */
  timeoutMs?: number | null | undefined;
  /** Aborting it removes the waiter and rejects with the signal's reason. */
  signal?: AbortSignal | null | undefined;
}

interface SemWaiter {
  weight: number;
  resolve: (release: () => void) => void;
  done: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

export class Semaphore {
  private permits: number;
  private available: number;
  private readonly queue = new Fifo<SemWaiter>();
  private readonly maxQueue: number;

  /**
   * @param permits   units of work allowed at once
   * @param maxQueue  waiters allowed before new ones are refused at once. Default unlimited.
   */
  constructor(permits: number, { maxQueue = Infinity }: { maxQueue?: number | undefined } = {}) {
    if (!(permits >= 1)) throw new RangeError('permits must be at least 1');
    this.permits = permits;
    this.available = permits;
    this.maxQueue = maxQueue;
  }

  /** Permits free now. O(1). */
  get free(): number {
    return this.available;
  }

  /** Waiters queued now (settled ones may be counted until they reach the front). O(1). */
  get waiting(): number {
    return this.queue.length;
  }

  /**
   * Waits for `weight` permits. Resolves to a release function (call it once). Rejects with
   * OverloadError when the queue is full or the wait times out, or with the signal's reason.
   */
  acquire({ weight = 1, timeoutMs = null, signal = null }: SemaphoreAcquireOptions = {}): Promise<() => void> {
    const w = Math.min(Math.max(1, Math.floor(weight)), this.permits);
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
    this.queue.dropWhile((x) => x.done);
    if (this.queue.length === 0 && this.available >= w) {
      this.available -= w;
      return Promise.resolve(this.releaser(w));
    }
    if (this.queue.length >= this.maxQueue) return Promise.reject(new OverloadError('semaphore queue is full', { lane: 'semaphore', retryAfterMs: 1000, reason: 'queue full' }));
    return new Promise((resolve, reject) => {
      const waiter: SemWaiter = { weight: w, resolve, done: false, timer: null };
      if (timeoutMs != null && Number.isFinite(timeoutMs)) {
        waiter.timer = setTimeout(() => {
          if (waiter.done) return;
          waiter.done = true;
          reject(new OverloadError(`waited ${timeoutMs} ms for a permit`, { lane: 'semaphore', retryAfterMs: 1000, reason: 'wait timeout' }));
          this.pump(); // it may have been blocking smaller waiters behind it
        }, timeoutMs);
      }
      signal?.addEventListener(
        'abort',
        () => {
          if (waiter.done) return;
          waiter.done = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          reject(signal.reason ?? new Error('aborted'));
          this.pump();
        },
        { once: true }
      );
      this.queue.push(waiter);
    });
  }

  /** Runs fn holding `weight` permits, releasing them however fn ends. */
  async run<R>(fn: () => Promise<R>, options?: SemaphoreAcquireOptions): Promise<R> {
    const release = await this.acquire(options);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Changes the number of permits at run time (a lease or an adaptive limit). O(1) plus waiters started. */
  setPermits(permits: number): void {
    if (!(permits >= 1)) return;
    this.available += permits - this.permits;
    this.permits = permits;
    this.pump();
  }

  private releaser(weight: number): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.available += weight;
      this.pump();
    };
  }

  private pump(): void {
    for (;;) {
      this.queue.dropWhile((x) => x.done);
      const head = this.queue.peek();
      if (!head || this.available < head.weight) return;
      this.queue.shift();
      head.done = true;
      if (head.timer) clearTimeout(head.timer);
      this.available -= head.weight;
      head.resolve(this.releaser(head.weight));
    }
  }
}

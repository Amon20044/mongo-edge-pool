/**
 * Queue-delay ("sojourn time") monitor, after CoDel (Nichols and Jacobson, "Controlling Queue
 * Delay", 2012) as adapted for request admission.
 *
 * A queue is healthy when it drains: some request in every `intervalMs` waits less than `targetMs`.
 * It is overloaded when even the luckiest request of a whole interval waited longer than the target,
 * which means a standing queue has formed. Counting queue length cannot tell those apart (a burst
 * that drains fast looks the same as a backlog); the minimum wait per interval can.
 *
 *   record      O(1)   one wait sample (0 for a request admitted without queueing)
 *   overloaded  O(1)   true while the last full interval's minimum wait exceeded the target
 *   memory      O(1)
 *
 * It also keeps an exponentially weighted moving average of the wait, reported to routers as the
 * object's queue delay.
 */
export interface SojournMonitorOptions {
  /** Acceptable standing queue delay, in ms. Default 10. */
  targetMs?: number | undefined;
  /** Window over which the minimum wait is taken, in ms. Default 100. */
  intervalMs?: number | undefined;
  /** Weight of a new sample in the moving average (0…1). Default 0.2. */
  alpha?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export class SojournMonitor {
  readonly targetMs: number;
  readonly intervalMs: number;
  private readonly alpha: number;
  private readonly now: () => number;
  private windowStart: number;
  private windowMin = Infinity;
  private lastMin = 0;
  private ewma = 0;

  constructor({ targetMs = 10, intervalMs = 100, alpha = 0.2, now = () => Date.now() }: SojournMonitorOptions = {}) {
    if (!(targetMs >= 0 && intervalMs > 0 && alpha > 0 && alpha <= 1)) throw new RangeError('need targetMs >= 0, intervalMs > 0, 0 < alpha <= 1');
    this.targetMs = targetMs;
    this.intervalMs = intervalMs;
    this.alpha = alpha;
    this.now = now;
    this.windowStart = now();
  }

  /** Records how long one request waited before it started, in ms. O(1). */
  record(waitMs: number): void {
    this.roll();
    const w = Math.max(0, waitMs);
    if (w < this.windowMin) this.windowMin = w;
    this.ewma += this.alpha * (w - this.ewma);
  }

  /** True while a standing queue exists (the last full interval never dipped below the target). O(1). */
  overloaded(): boolean {
    this.roll();
    return this.lastMin > this.targetMs;
  }

  /** Smoothed queue delay in ms, for load reports. O(1). */
  get delayMs(): number {
    return this.ewma;
  }

  private roll(): void {
    const t = this.now();
    if (t - this.windowStart < this.intervalMs) return;
    // An interval with no samples had no queue: it counts as healthy.
    this.lastMin = this.windowMin === Infinity ? 0 : this.windowMin;
    // More than one interval passed in silence: the queue cannot still be standing.
    if (t - this.windowStart >= 2 * this.intervalMs) this.lastMin = 0;
    this.windowMin = Infinity;
    this.windowStart = t;
    if (this.lastMin === 0) this.ewma *= 0.5;
  }
}

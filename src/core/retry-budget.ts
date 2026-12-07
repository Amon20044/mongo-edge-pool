/**
 * Retry budget (as in Finagle and Envoy): retries may add at most `ratio` extra load on top of the
 * original requests, plus a small floor so a quiet service can still retry.
 *
 * Every request deposits `ratio` tokens; every retry or hedge withdraws one. A floor of
 * `minPerSecond` tokens refills over time. When a whole system is overloaded, every attempt fails,
 * and unbounded retries would multiply the load exactly when it hurts most; the budget caps that
 * amplification at 1 + ratio.
 *
 *   onRequest, tryRetry   O(1)      memory O(1)
 */
export interface RetryBudgetOptions {
  /** Extra load retries may add, as a fraction of requests. Default 0.1 (10%). */
  ratio?: number | undefined;
  /** Retries always allowed per second, even with no traffic. Default 10. */
  minPerSecond?: number | undefined;
  /** Most tokens saved up. Default 100. */
  maxTokens?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export class RetryBudget {
  private readonly ratio: number;
  private readonly minPerSecond: number;
  private readonly maxTokens: number;
  private readonly now: () => number;
  private tokens: number;
  private at: number;
  private allowed = 0;
  private denied = 0;

  constructor({ ratio = 0.1, minPerSecond = 10, maxTokens = 100, now = () => Date.now() }: RetryBudgetOptions = {}) {
    if (!(ratio >= 0 && minPerSecond >= 0 && maxTokens >= 1)) throw new RangeError('need ratio >= 0, minPerSecond >= 0, maxTokens >= 1');
    this.ratio = ratio;
    this.minPerSecond = minPerSecond;
    this.maxTokens = maxTokens;
    this.now = now;
    this.tokens = Math.min(maxTokens, minPerSecond);
    this.at = now();
  }

  /** Counts one original request. O(1). */
  onRequest(): void {
    this.refill();
    this.tokens = Math.min(this.maxTokens, this.tokens + this.ratio);
  }

  /** Takes a token for a retry or hedge; false means do not retry. O(1). */
  tryRetry(): boolean {
    this.refill();
    if (this.tokens >= 1) {
      this.tokens -= 1;
      this.allowed += 1;
      return true;
    }
    this.denied += 1;
    return false;
  }

  stats(): { tokens: number; allowed: number; denied: number } {
    this.refill();
    return { tokens: this.tokens, allowed: this.allowed, denied: this.denied };
  }

  private refill(): void {
    const t = this.now();
    const dt = Math.max(0, t - this.at) / 1000;
    this.at = t;
    if (dt > 0) this.tokens = Math.min(this.maxTokens, this.tokens + dt * this.minPerSecond);
  }
}

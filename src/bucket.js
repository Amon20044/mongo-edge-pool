'use strict';

/**
 * Token bucket: an operations-per-second budget (for example the 500 ops/s of an Atlas Flex
 * cluster), shared by lanes with weights, borrowing allowed.
 *
 * Each lane has a guaranteed rate (its share of `ratePerSec`) and a bucket of `burst` tokens. A lane
 * that is out of its own tokens may borrow from the shared spare pool (what idle lanes did not use),
 * so unused capacity is never wasted, but a busy lane can never take another lane's guaranteed share.
 * Refill is computed lazily from elapsed time: O(lanes) per call, no timers.
 */
class TokenBuckets {
  constructor({ ratePerSec, lanes, burstSeconds = 1, now = () => Date.now() }) {
    if (!(ratePerSec > 0)) throw new Error('ratePerSec must be positive');
    const total = lanes.reduce((n, l) => n + Math.max(0, l.share ?? l.weight ?? 1), 0) || 1;
    this.now = now;
    this.ratePerSec = ratePerSec;
    this.lanes = new Map(
      lanes.map((l) => {
        const rate = (ratePerSec * Math.max(0, l.share ?? l.weight ?? 1)) / total;
        const burst = Math.max(1, rate * burstSeconds);
        return [l.name, { rate, burst, tokens: burst, borrowed: 0 }];
      })
    );
    this.spare = 0;
    this.spareMax = ratePerSec * burstSeconds;
    this.at = now();
  }

  refill() {
    const t = this.now();
    const dt = Math.max(0, (t - this.at) / 1000);
    this.at = t;
    if (!dt) return;
    for (const lane of this.lanes.values()) {
      const add = lane.rate * dt;
      const room = lane.burst - lane.tokens;
      lane.tokens += Math.min(add, room);
      this.spare = Math.min(this.spareMax, this.spare + Math.max(0, add - room)); // overflow is spare
    }
  }

  /**
   * Takes `cost` tokens for a lane: true if it may go now. Otherwise returns the milliseconds until
   * it could (a Retry-After hint), as { ok: false, waitMs }.
   */
  take(laneName, cost = 1) {
    const lane = this.lanes.get(laneName);
    if (!lane) throw new Error(`unknown lane ${laneName}`);
    this.refill();
    if (lane.tokens >= cost) {
      lane.tokens -= cost;
      return { ok: true };
    }
    const own = Math.max(0, lane.tokens);
    const need = cost - own;
    if (this.spare >= need) {
      lane.tokens -= own;
      this.spare -= need;
      lane.borrowed += need;
      return { ok: true, borrowed: need };
    }
    const missing = cost - Math.max(0, lane.tokens) - this.spare;
    return { ok: false, waitMs: Math.ceil((missing / Math.max(lane.rate, 1e-9)) * 1000) };
  }

  stats() {
    this.refill();
    return { ratePerSec: this.ratePerSec, spare: Math.floor(this.spare), lanes: Object.fromEntries([...this.lanes].map(([k, l]) => [k, { rate: l.rate, tokens: Math.floor(l.tokens), borrowed: Math.floor(l.borrowed) }])) };
  }
}

module.exports = { TokenBuckets };

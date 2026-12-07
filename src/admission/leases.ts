/**
 * Hierarchical admission: one coordinator holds the global budget (connections or operations in
 * flight across every executor) and grants it to executors in leased blocks, so a database
 * operation never needs a network hop to the coordinator. An executor spends its block locally and
 * asks again only when it runs low. This is a distributed semaphore with renewable leases.
 *
 * - grant(executor, want)  gives up to `want` permits (never more than what is free, never more than
 *                          `maxBlock`), valid for `ttlMs`. Returns { granted, expiresAt, epoch }.
 * - renew / release        an executor renews what it uses and returns what it does not.
 * - expiry                 a lease that was not renewed in time is reclaimed (its executor died or was
 *                          evicted), so the total granted can never stay above the budget for longer
 *                          than one TTL: sum(granted) <= budget at all times.
 * - epoch                  every grant has a new epoch (a fencing token); a renewal of an older epoch
 *                          (a stale executor) is refused, so an executor that lost its lease cannot
 *                          keep spending it.
 *
 * Complexity: O(E) per call for E executors (each call reclaims expired leases). Memory O(E).
 * Deterministic: tests pass `now`.
 */

export interface Lease {
  permits: number;
  expiresAt: number;
  epoch: number;
}

export interface Grant {
  granted: number;
  expiresAt: number;
  epoch: number;
}

export interface LeaseTableOptions {
  /** Permits shared by every executor. */
  budget: number;
  /** How long a lease lasts without renewal, in ms. Default 30000. */
  ttlMs?: number | undefined;
  /** Most permits one executor may hold. Default unlimited. */
  maxBlock?: number | undefined;
  /** Clock (tests). */
  now?: (() => number) | undefined;
}

export interface LeaseTableStats {
  budget: number;
  granted: number;
  leases: Record<string, { permits: number; expiresInMs: number }>;
}

export class LeaseTable {
  budget: number;
  readonly ttlMs: number;
  readonly maxBlock: number;
  /** Increases with every grant. */
  epoch = 0;
  /** executor → lease. */
  readonly leases: Map<string, Lease> = new Map();
  private readonly now: () => number;

  constructor({ budget, ttlMs = 30000, maxBlock = Infinity, now = () => Date.now() }: LeaseTableOptions) {
    if (!(budget > 0)) throw new Error('budget must be positive');
    this.budget = budget;
    this.ttlMs = ttlMs;
    this.maxBlock = maxBlock;
    this.now = now;
  }

  private reclaim(): void {
    const t = this.now();
    for (const [id, l] of this.leases) if (l.expiresAt <= t) this.leases.delete(id);
  }

  /** Permits granted now (after reclaiming expired leases). O(E). */
  granted(): number {
    this.reclaim();
    let n = 0;
    for (const l of this.leases.values()) n += l.permits;
    return n;
  }

  /** Permits not granted to anyone. O(E). */
  free(): number {
    return Math.max(0, this.budget - this.granted());
  }

  /** Grants up to `want` permits to an executor, replacing its previous lease. O(E). */
  grant(executor: string, want: number): Grant {
    this.reclaim();
    const current = this.leases.get(executor);
    const othersHold = this.granted() - (current?.permits ?? 0);
    const permits = Math.max(0, Math.min(Math.floor(want), this.maxBlock, this.budget - othersHold));
    this.epoch += 1;
    const lease: Lease = { permits, expiresAt: this.now() + this.ttlMs, epoch: this.epoch };
    if (permits > 0) this.leases.set(executor, lease);
    else this.leases.delete(executor);
    return { granted: permits, expiresAt: lease.expiresAt, epoch: lease.epoch };
  }

  /** Extends a live lease of the same epoch; false if it expired or was replaced (ask again). O(E). */
  renew(executor: string, epoch: number): boolean {
    this.reclaim();
    const l = this.leases.get(executor);
    if (!l || l.epoch !== epoch) return false;
    l.expiresAt = this.now() + this.ttlMs;
    return true;
  }

  /** Returns a lease of the given epoch. O(1). */
  release(executor: string, epoch: number): void {
    const l = this.leases.get(executor);
    if (l && l.epoch === epoch) this.leases.delete(executor);
  }

  /** Changes the budget (for example after a plan change). Leases above it run out within one TTL. */
  setBudget(budget: number): void {
    if (budget > 0) this.budget = budget;
  }

  stats(): LeaseTableStats {
    this.reclaim();
    const t = this.now();
    return { budget: this.budget, granted: this.granted(), leases: Object.fromEntries([...this.leases].map(([k, l]) => [k, { permits: l.permits, expiresInMs: l.expiresAt - t }])) };
  }
}

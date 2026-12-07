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
 * Data structures: a map executor → lease, a running total of granted permits, and a min-heap of
 * expiry times with lazy deletion (a renewal pushes a new entry; stale entries are skipped when
 * they reach the top, and the heap is compacted when stale entries outnumber live ones).
 *
 * Complexity for E executors: grant, renew and release O(log E) amortized; reclaiming k expired
 * leases O(k log E); granted() and free() O(1) after reclaiming. Memory O(E).
 * Deterministic: tests pass `now`.
 */
import { MinHeap } from '../core/heap.js';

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

/** A heap entry: which executor, and the epoch and expiry it was pushed for (to detect staleness). */
interface Expiry {
  executor: string;
  epoch: number;
  expiresAt: number;
}

export class LeaseTable {
  budget: number;
  readonly ttlMs: number;
  readonly maxBlock: number;
  /** Increases with every grant. */
  epoch = 0;
  private readonly live = new Map<string, Lease>();
  private readonly expiries = new MinHeap<Expiry>();
  private total = 0;
  private readonly now: () => number;

  constructor({ budget, ttlMs = 30000, maxBlock = Infinity, now = () => Date.now() }: LeaseTableOptions) {
    if (!(budget > 0)) throw new Error('budget must be positive');
    this.budget = budget;
    this.ttlMs = ttlMs;
    this.maxBlock = maxBlock;
    this.now = now;
  }

  /** The live leases, executor → lease (read-only view, for persistence). */
  get leases(): ReadonlyMap<string, Lease> {
    return this.live;
  }

  /** Restores a lease read back from storage (a coordinator restart). O(log E). */
  restore(executor: string, lease: Lease): void {
    this.remove(executor);
    this.live.set(executor, { ...lease });
    this.total += lease.permits;
    this.expiries.push(lease.expiresAt, { executor, epoch: lease.epoch, expiresAt: lease.expiresAt });
    if (lease.epoch > this.epoch) this.epoch = lease.epoch;
  }

  /** Permits granted now (after reclaiming expired leases). Amortized O(log E) per expired lease. */
  granted(): number {
    this.reclaim();
    return this.total;
  }

  /** Permits not granted to anyone. */
  free(): number {
    return Math.max(0, this.budget - this.granted());
  }

  /** Grants up to `want` permits to an executor, replacing its previous lease. O(log E) amortized. */
  grant(executor: string, want: number): Grant {
    this.reclaim();
    const current = this.live.get(executor);
    const othersHold = this.total - (current?.permits ?? 0);
    const permits = Math.max(0, Math.min(Math.floor(want), this.maxBlock, this.budget - othersHold));
    this.epoch += 1;
    const expiresAt = this.now() + this.ttlMs;
    this.remove(executor);
    if (permits > 0) {
      this.live.set(executor, { permits, expiresAt, epoch: this.epoch });
      this.total += permits;
      this.pushExpiry(executor, this.epoch, expiresAt);
    }
    return { granted: permits, expiresAt, epoch: this.epoch };
  }

  /** Extends a live lease of the same epoch; false if it expired or was replaced (ask again). O(log E). */
  renew(executor: string, epoch: number): boolean {
    this.reclaim();
    const l = this.live.get(executor);
    if (!l || l.epoch !== epoch) return false;
    l.expiresAt = this.now() + this.ttlMs;
    this.pushExpiry(executor, epoch, l.expiresAt);
    return true;
  }

  /** Returns a lease of the given epoch. O(1); its heap entry becomes stale. */
  release(executor: string, epoch: number): void {
    const l = this.live.get(executor);
    if (l && l.epoch === epoch) this.remove(executor);
  }

  /** Changes the budget (for example after a plan change). Leases above it run out within one TTL. */
  setBudget(budget: number): void {
    if (budget > 0) this.budget = budget;
  }

  stats(): LeaseTableStats {
    this.reclaim();
    const t = this.now();
    return { budget: this.budget, granted: this.total, leases: Object.fromEntries([...this.live].map(([k, l]) => [k, { permits: l.permits, expiresInMs: l.expiresAt - t }])) };
  }

  private remove(executor: string): void {
    const l = this.live.get(executor);
    if (!l) return;
    this.total -= l.permits;
    this.live.delete(executor);
  }

  private pushExpiry(executor: string, epoch: number, expiresAt: number): void {
    this.expiries.push(expiresAt, { executor, epoch, expiresAt });
    // Lazy deletion leaves stale entries behind; compact once they outnumber the live leases, so the
    // heap stays O(E). The O(n) rebuild runs after Ω(n) pushes, so it is amortized O(1) per push.
    if (this.expiries.size > 2 * this.live.size + 16) this.expiries.filter((_, e) => this.isCurrent(e));
  }

  private isCurrent(e: Expiry): boolean {
    const l = this.live.get(e.executor);
    return l !== undefined && l.epoch === e.epoch && l.expiresAt === e.expiresAt;
  }

  /** Removes every lease whose expiry has passed. O(k log E) for k entries popped. */
  private reclaim(): void {
    const t = this.now();
    for (;;) {
      const key = this.expiries.peekKey();
      if (key === undefined || key > t) return;
      const e = this.expiries.pop() as Expiry;
      if (this.isCurrent(e)) this.remove(e.executor);
    }
  }
}

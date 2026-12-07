// Type declarations for mongo-edge-pool/admission.

export interface Lane {
  name: string;
  /** Share of capacity when lanes compete (deficit round robin). */
  weight: number;
  /** Capacity only this lane (or a more important one) may use. */
  reserve?: number;
  /** Served before every non-strict lane. */
  strict?: boolean;
  /** Longest queue before new requests are refused at once. */
  maxQueue?: number;
  /** Longest wait in the queue before a request is refused. */
  maxWaitMs?: number;
}

export const DEFAULT_LANES: readonly Lane[];

export class OverloadError extends Error {
  constructor(message: string, info: { lane: string; retryAfterMs: number; reason: string });
  readonly name: 'OverloadError';
  readonly lane: string;
  readonly retryAfterMs: number;
  readonly reason: string;
  readonly status: 429;
}

export interface AcquireOptions {
  cost?: number;
  signal?: AbortSignal | null;
  timeoutMs?: number | null;
}

export class PriorityAdmission {
  constructor(options: { limit: number; lanes?: readonly Lane[]; ageAfterMs?: number; now?: () => number });
  readonly limit: number;
  readonly inFlight: number;
  /** Waits for a slot; resolves to the release function. Rejects with OverloadError when full. */
  acquire(lane: string, options?: AcquireOptions): Promise<() => void>;
  run<R>(lane: string, fn: () => Promise<R>, options?: AcquireOptions): Promise<R>;
  setLimit(limit: number): void;
  stats(): Record<string, unknown>;
}

export class AdaptiveLimit {
  constructor(options?: {
    initial?: number;
    min?: number;
    max?: number;
    step?: number;
    backoff?: number;
    tolerance?: number;
    windowMs?: number;
    minSamples?: number;
    cooldownMs?: number;
    baselineDecay?: number;
    onChange?: (limit: number, info: Record<string, unknown>) => void;
    now?: () => number;
  });
  limit: number;
  min: number;
  max: number;
  observe(sample: { latencyMs: number; overloaded?: boolean; inFlight?: number }): void;
}

export function isOverloadError(error: unknown): boolean;

export class TokenBuckets {
  constructor(options: { ratePerSec: number; lanes: Array<{ name: string; weight: number }>; burstSeconds?: number; now?: () => number });
  take(lane: string, cost?: number): { ok: true; borrowed?: number } | { ok: false; waitMs: number };
  stats(): Record<string, unknown>;
}

export class CircuitBreaker {
  constructor(options?: { failureThreshold?: number; openMs?: number; now?: () => number });
  readonly state: 'closed' | 'open' | 'half-open';
  allow(): boolean;
  success(): void;
  failure(): void;
}

export class ExecutorRouter {
  constructor(options: { executors: string[]; breaker?: { failureThreshold?: number; openMs?: number }; random?: () => number; now?: () => number });
  /** Rendezvous hashing: the same key goes to the same healthy executor. */
  forKey(key: string): string;
  /** Power of two choices over healthy executors. */
  pick(): string;
  run<R>(fn: (executorId: string) => Promise<R>, options?: { key?: string | null }): Promise<R>;
}

export class LeaseTable {
  constructor(options: { budget: number; ttlMs?: number; maxBlock?: number; now?: () => number });
  grant(executor: string, want: number): { granted: number; expiresAt: number; epoch: number };
  renew(executor: string, epoch: number): boolean;
  release(executor: string, epoch: number): void;
  setBudget(budget: number): void;
  stats(): Record<string, unknown>;
}

export class Gate {
  constructor(options?: {
    lanes?: readonly Lane[];
    limit?: number | { initial?: number; min?: number; max?: number };
    opsPerSec?: number | null;
    now?: () => number;
    onLimit?: ((limit: number, info: Record<string, unknown>) => void) | null;
  });
  readonly admission: PriorityAdmission;
  readonly adaptive: AdaptiveLimit;
  run<R>(lane: string, fn: () => Promise<R>, options?: AcquireOptions): Promise<R>;
  stats(): Record<string, unknown>;
}

export interface LeaseCoordinatorStub {
  grant(executor: string, want: number): Promise<{ granted: number; expiresAt: number; epoch: number }>;
  renew(executor: string, epoch: number): Promise<boolean>;
  release(executor: string, epoch: number): Promise<boolean>;
}

/** Returns the coordinator Durable Object class (leases persisted in its storage). */
export function createLeaseCoordinator(options: { budget: number; ttlMs?: number; maxBlock?: number }): new (state: DurableObjectState, env: Record<string, unknown>) => LeaseCoordinatorStub & {
  stats(): Promise<Record<string, unknown>>;
  fetch(request: Request): Promise<Response>;
};

export class LeaseClient {
  constructor(options: { coordinator: LeaseCoordinatorStub; executor: string; want: number; gate?: Gate; renewBeforeMs?: number; now?: () => number });
  ensure(): Promise<{ granted: number; expiresAt: number; epoch: number }>;
  close(): Promise<void>;
}

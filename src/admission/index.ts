// mongo-edge-pool/admission: finer control inside one pool object, for when a single in-flight limit
// is not enough: priority lanes with reserved capacity, an adaptive (AIMD) limit, ops-per-second
// budgets, rendezvous and power-of-two routing, and a global budget leased from a coordinator object.
//
// Optional. The pool (`mongo-edge-pool`) works without it.

export { PriorityAdmission, OverloadError, DEFAULT_LANES } from './admission.js';
export type { Lane, AcquireOptions, Release, OverloadReason, PriorityAdmissionOptions, PriorityAdmissionStats } from './admission.js';
export { AdaptiveLimit, isOverloadError, isConnectionError } from './adaptive.js';
export type { AdaptiveLimitOptions, AdaptiveSample } from './adaptive.js';
export { TokenBuckets } from './bucket.js';
export type { TokenBucketsOptions, TokenBucketsStats, TakeResult } from './bucket.js';
export { ExecutorRouter, CircuitBreaker, fnv1a } from './router.js';
export type { ExecutorRouterOptions, CircuitBreakerOptions, BreakerState } from './router.js';
export { LeaseTable } from './leases.js';
export type { Lease, Grant, LeaseTableOptions, LeaseTableStats } from './leases.js';
export { Gate } from './gate.js';
export type { GateOptions, GateStats } from './gate.js';
export { createLeaseCoordinator, LeaseClient } from './coordinator.js';
export type { LeaseCoordinator, LeaseCoordinatorStub, LeaseCoordinatorOptions, LeaseClientOptions, StorageLike, DurableObjectBase } from './coordinator.js';
export { Semaphore } from './semaphore.js';
export type { SemaphoreAcquireOptions } from './semaphore.js';
export { SojournMonitor } from '../core/sojourn.js';
export type { SojournMonitorOptions } from '../core/sojourn.js';
export { LatencyHistogram } from '../core/histogram.js';
export type { LatencyHistogramOptions } from '../core/histogram.js';
export { SingleFlight } from '../core/single-flight.js';
export { Batcher } from '../core/batcher.js';
export type { BatcherOptions } from '../core/batcher.js';
export { RetryBudget } from '../core/retry-budget.js';
export type { RetryBudgetOptions } from '../core/retry-budget.js';
export { MinHeap } from '../core/heap.js';
export { selectKth, quantile } from '../core/select.js';
export { Fifo } from '../core/fifo.js';

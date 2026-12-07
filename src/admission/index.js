// mongo-edge-pool/admission: finer control inside one pool object, for when a single in-flight limit
// is not enough: priority lanes with reserved capacity, an adaptive (AIMD) limit, ops-per-second
// budgets, and a global budget leased from a coordinator object.
//
// Optional. The pool (`mongo-edge-pool`) works without it.

export { PriorityAdmission, OverloadError, DEFAULT_LANES } from './admission.js';
export { AdaptiveLimit, isOverloadError } from './adaptive.js';
export { TokenBuckets } from './bucket.js';
export { ExecutorRouter, CircuitBreaker } from './router.js';
export { LeaseTable } from './leases.js';
export { Gate } from './gate.js';
export { createLeaseCoordinator, LeaseClient } from './coordinator.js';

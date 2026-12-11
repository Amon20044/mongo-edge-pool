/**
 * Global connection budgeting: turns "my cluster allows N connections" into per-object settings.
 *
 * Every awake object opens one MongoClient, which uses up to `maxPoolSize` operation sockets plus
 * two monitoring sockets per replica-set member. During a deploy, old and new versions of the pool
 * can be awake at once. So the worst case is
 *
 *   connections = reserveConnections + copies × (poolSize + namedObjects) × (maxPoolSize + 2 × members)
 *
 * and the largest safe maxPoolSize is
 *
 *   maxPoolSize = ⌊ (maxConnections − reserveConnections) ÷ (copies × objects) ⌋ − 2 × members.
 *
 * O(1) time and memory.
 */
export interface ConnectionPlanInput {
  /** Connections set aside for other clients and recovery. */
  reserveConnections?: number | undefined;
  /** Connections your cluster allows this application (your share of the tier's limit). */
  maxConnections: number;
  /** Pool objects that may wake (POOL_SIZE). */
  poolSize: number;
  /** Objects outside the pool, such as an admin object. Default 1. */
  namedObjects?: number | undefined;
  /** Replica-set members the driver monitors. Default 3. */
  replicaSetMembers?: number | undefined;
  /** Count a second copy of the pool, for deploy overlap. Default true. */
  deployOverlap?: boolean | undefined;
  /** Upper bound for maxPoolSize. Default 100 (the driver's default). */
  maxPoolSizeCap?: number | undefined;
}

export interface ConnectionPlan {
  /** maxPoolSize to pass to edgeClientOptions(), at least 1. */
  maxPoolSize: number;
  /** Connections the plan uses at most. */
  worstCase: number;
  /** The plan fits the budget. False means even maxPoolSize 1 is too much: lower poolSize. */
  fits: boolean;
  /** Human-readable notes. */
  notes: string[];
}

/** Plans per-object connection limits from a cluster-wide budget. O(1). */
export function planConnections({ maxConnections, reserveConnections = 0, poolSize, namedObjects = 1, replicaSetMembers = 3, deployOverlap = true, maxPoolSizeCap = 100 }: ConnectionPlanInput): ConnectionPlan {
  if (![maxConnections, poolSize, namedObjects, replicaSetMembers, maxPoolSizeCap].every(Number.isSafeInteger) || !(maxConnections > 0 && poolSize >= 1 && namedObjects >= 0 && replicaSetMembers >= 1 && maxPoolSizeCap >= 1)) throw new RangeError('need maxConnections > 0, poolSize >= 1, namedObjects >= 0, replicaSetMembers >= 1');
  if (!Number.isSafeInteger(reserveConnections) || reserveConnections < 0) throw new RangeError('invalid reserveConnections');
  const copies = deployOverlap ? 2 : 1;
  const objects = copies * (poolSize + namedObjects);
  const monitoring = 2 * replicaSetMembers;
  const raw = Math.floor((maxConnections - reserveConnections) / objects) - monitoring;
  const maxPoolSize = Math.max(1, Math.min(maxPoolSizeCap, raw));
  const worstCase = reserveConnections + objects * (maxPoolSize + monitoring);
  const fits = worstCase <= maxConnections;
  const notes: string[] = [];
  if (!fits) notes.push(`Even maxPoolSize 1 needs ${worstCase} connections. Lower POOL_SIZE or raise the budget.`);
  if (raw > maxPoolSizeCap) notes.push(`Capped at maxPoolSize ${maxPoolSizeCap}; the budget allows more.`);
  if (deployOverlap) notes.push('Counts two copies of the pool, for the overlap during a deploy.');
  return { maxPoolSize, worstCase, fits, notes };
}

/** Monitoring sockets a MongoClient keeps open on each node: the monitor and the RTT pinger. */
export const MONITOR_SOCKETS = 2;

export interface ElasticPlanInput {
  /** Connections per MongoDB node this app may use (POOL_MAX_CONNECTIONS). */
  maxConnections: number;
  /** Pool objects that may wake (POOL_SIZE). */
  poolSize: number;
  /** Replica-set members (POOL_REPLICA_MEMBERS), for the uncoordinated split. Default 3. */
  replicaSetMembers?: number | undefined;
  /** The most one object may open (POOL_OBJECT_CONNECTIONS or maxPoolSize); 0 or unset: automatic. */
  objectConnections?: number | undefined;
}

export interface ElasticPlan {
  /** The driver's maxPoolSize: the most one object may ever open, and only inside its lease. */
  maxPoolSize: number;
  /**
   * Operations an object may run before object 0 has granted it a lease, and again whenever its
   * lease runs out unrenewed. Object 0 keeps this much (plus monitoring) free for every object that
   * is asleep, so an object that wakes never pushes the pool over the budget.
   */
  wake: number;
  /** What a waking object costs on one node: wake + MONITOR_SOCKETS. Object 0 reserves it per sleeping object. */
  wakeCost: number;
}

/**
 * Elastic connections: with POOL_MAX_CONNECTIONS and coordination, objects share the budget through
 * leases from object 0 instead of a static split. An object may grow to `maxPoolSize` (half the
 * budget, at most 100, the driver's default) while its lease allows, and starts at `wake`: the
 * smaller of 8 and the static split from planConnections, which is safe with no coordination at all.
 * O(1).
 */
export function planElastic({ maxConnections, poolSize, replicaSetMembers = 3, objectConnections = 0 }: ElasticPlanInput): ElasticPlan {
  const maxPoolSize = objectConnections > 0 ? Math.floor(objectConnections) : Math.max(8, Math.min(100, Math.floor(maxConnections / 2) - MONITOR_SOCKETS));
  const split = planConnections({ maxConnections, poolSize, replicaSetMembers }).maxPoolSize;
  const wake = Math.max(1, Math.min(8, maxPoolSize, split));
  return { maxPoolSize, wake, wakeCost: wake + MONITOR_SOCKETS };
}

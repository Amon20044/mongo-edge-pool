/**
 * Global connection budgeting: turns "my cluster allows N connections" into per-object settings.
 *
 * Every awake object opens one MongoClient, which uses up to `maxPoolSize` operation sockets plus
 * two monitoring sockets per replica-set member. During a deploy, old and new versions of the pool
 * can be awake at once. So the worst case is
 *
 *   connections = copies × (poolSize + namedObjects) × (maxPoolSize + 2 × members)
 *
 * and the largest safe maxPoolSize is
 *
 *   maxPoolSize = ⌊ maxConnections ÷ (copies × objects) ⌋ − 2 × members.
 *
 * O(1) time and memory.
 */
export interface ConnectionPlanInput {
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
export function planConnections({ maxConnections, poolSize, namedObjects = 1, replicaSetMembers = 3, deployOverlap = true, maxPoolSizeCap = 100 }: ConnectionPlanInput): ConnectionPlan {
  if (!(maxConnections > 0 && poolSize >= 1 && namedObjects >= 0 && replicaSetMembers >= 1)) throw new RangeError('need maxConnections > 0, poolSize >= 1, namedObjects >= 0, replicaSetMembers >= 1');
  const copies = deployOverlap ? 2 : 1;
  const objects = copies * (poolSize + namedObjects);
  const monitoring = 2 * replicaSetMembers;
  const raw = Math.floor(maxConnections / objects) - monitoring;
  const maxPoolSize = Math.max(1, Math.min(maxPoolSizeCap, raw));
  const worstCase = objects * (maxPoolSize + monitoring);
  const fits = worstCase <= maxConnections;
  const notes: string[] = [];
  if (!fits) notes.push(`Even maxPoolSize 1 needs ${worstCase} connections. Lower POOL_SIZE or raise the budget.`);
  if (raw > maxPoolSizeCap) notes.push(`Capped at maxPoolSize ${maxPoolSizeCap}; the budget allows more.`);
  if (deployOverlap) notes.push('Counts two copies of the pool, for the overlap during a deploy.');
  return { maxPoolSize, worstCase, fits, notes };
}

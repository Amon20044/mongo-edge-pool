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

export interface BudgetPlanInput {
  /**
   * Connections this app may use, in the unit of `scope`: per replica-set member (dedicated tiers,
   * self-hosted) or for the whole cluster (Atlas M0 and Flex count every socket on every member).
   * Leave headroom outside it for other clients and for a deploy's old and new versions overlapping.
   */
  budget: number;
  /** maxPoolSize each object would like (the driver's operation sockets). */
  maxPoolSize: number;
  /**
   * A fixed number of routed objects: the budget then lowers maxPoolSize to fit. Omit it to derive
   * the routing range (how many objects may wake) from the budget instead.
   */
  objects?: number | undefined;
  /** Objects outside the routing range that each own a client too (lanes, an admin object). Default 0. */
  reservedObjects?: number | undefined;
  /** Upper bound for a derived routing range. Default 64. */
  maxObjects?: number | undefined;
  /** 'member' (default) or 'cluster': the unit of `budget`. */
  scope?: 'member' | 'cluster' | undefined;
  /** Replica-set members, used only with scope 'cluster'. Default 3. */
  replicaSetMembers?: number | undefined;
}

export interface BudgetPlan {
  /** Routed objects that may wake: the pool ceiling (0 when the input is invalid). */
  objects: number;
  /** maxPoolSize for each object (0 when the input is invalid). */
  maxPoolSize: number;
  /** Connections every object awake at once would use, reserved objects included, in the unit of `budget`. */
  connections: number;
  /** The plan fits the budget. */
  fits: boolean;
  /** Why the plan differs from what was asked: invalid input, a cap, a lowered pool. Never thrown. */
  warnings: string[];
}

/**
 * The routing range from a connection budget, or the pool size for a fixed range. Every object that
 * may wake owns one MongoClient: up to `maxPoolSize` operation sockets plus MONITOR_SOCKETS
 * monitoring sockets on each member, so one object costs
 *
 *   perObject = maxPoolSize + MONITOR_SOCKETS              (scope 'member', the operation sockets are on one member)
 *   perObject = maxPoolSize + MONITOR_SOCKETS × members    (scope 'cluster': every member counts)
 *
 * and, deriving the range, objects = ⌊ budget ÷ perObject ⌋ − reservedObjects, at most maxObjects.
 * With a fixed `objects`, maxPoolSize = ⌊ budget ÷ (objects + reservedObjects) ⌋ − monitoring.
 *
 * Unlike planConnections it never throws, so a typo in a Worker var cannot take production down: an
 * invalid input gives `objects: 0, maxPoolSize: 0, fits: false` and a warning, and the caller keeps its
 * fixed default. It counts no deploy overlap: keep that headroom outside `budget`. O(1).
 */
export function planFromBudget({ budget, maxPoolSize, objects, reservedObjects = 0, maxObjects = 64, scope = 'member', replicaSetMembers = 3 }: BudgetPlanInput): BudgetPlan {
  const warnings: string[] = [];
  const invalid = (message: string): BudgetPlan => ({ objects: 0, maxPoolSize: 0, connections: 0, fits: false, warnings: [message] });
  const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
  if (!positive(budget)) return invalid(`budget must be a positive integer, got ${JSON.stringify(budget)}`);
  if (!positive(maxPoolSize)) return invalid(`maxPoolSize must be a positive integer, got ${JSON.stringify(maxPoolSize)}`);
  if (!Number.isSafeInteger(reservedObjects) || reservedObjects < 0) return invalid(`reservedObjects must be a non-negative integer, got ${JSON.stringify(reservedObjects)}`);
  if (!positive(maxObjects)) return invalid(`maxObjects must be a positive integer, got ${JSON.stringify(maxObjects)}`);
  if (scope !== 'member' && scope !== 'cluster') return invalid(`scope must be 'member' or 'cluster', got ${JSON.stringify(scope)}`);
  if (!positive(replicaSetMembers)) return invalid(`replicaSetMembers must be a positive integer, got ${JSON.stringify(replicaSetMembers)}`);
  if (objects !== undefined && !positive(objects)) return invalid(`objects must be a positive integer, got ${JSON.stringify(objects)}`);
  const monitoring = MONITOR_SOCKETS * (scope === 'cluster' ? replicaSetMembers : 1);
  const unit = scope === 'cluster' ? 'for the cluster' : 'per member';

  if (objects === undefined) {
    const perObject = maxPoolSize + monitoring;
    const raw = Math.floor(budget / perObject) - reservedObjects;
    if (raw < 1) {
      const needed = (reservedObjects + 1) * perObject;
      return invalid(`a budget of ${budget} ${unit} holds no routed object at maxPoolSize ${maxPoolSize}: it needs at least ${needed} (${reservedObjects} reserved + 1, ${perObject} each)`);
    }
    const range = Math.min(raw, maxObjects);
    if (raw > maxObjects) warnings.push(`the budget allows ${raw} objects; capped at ${maxObjects}`);
    return { objects: range, maxPoolSize, connections: (range + reservedObjects) * perObject, fits: true, warnings };
  }

  const owners = objects + reservedObjects;
  const raw = Math.floor(budget / owners) - monitoring;
  const pool = Math.max(1, Math.min(maxPoolSize, raw));
  const connections = owners * (pool + monitoring);
  const fits = connections <= budget;
  if (!fits) warnings.push(`a budget of ${budget} ${unit} is too small for ${owners} objects (${1 + monitoring} connections each at least); using maxPoolSize 1. Raise the budget or lower the number of objects.`);
  else if (pool < maxPoolSize) warnings.push(`maxPoolSize lowered from ${maxPoolSize} to ${pool} to fit ${owners} objects in a budget of ${budget} ${unit}`);
  return { objects, maxPoolSize: pool, connections, fits, warnings };
}

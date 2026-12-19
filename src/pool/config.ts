// Pool settings from Worker vars, validated. A missing or invalid value falls back to its default and
// is reported in `warnings`, never thrown: a typo in a var must not take production down.

/**
 * Cloudflare location hints: https://developers.cloudflare.com/durable-objects/reference/data-location/
 * `apac-ne` (North-East Asia) and `apac-se` (South-East Asia, Singapore) narrow `apac`.
 */
export const LOCATION_HINTS: readonly string[] = Object.freeze(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me']);

type IntegerKey = 'size' | 'cells' | 'idleMs' | 'maxInFlight' | 'maxAttempts' | 'hintTtlMs' | 'maxConnections' | 'reserveConnections' | 'objectConnections' | 'replicaSetMembers';

/** key → [var suffix, default, min, max, meaning] */
const INTEGERS: Readonly<Record<IntegerKey, readonly [string, number, number, number, string]>> = {
  size: ['SIZE', 4, 1, 64, 'most objects that may wake per cell (the ceiling, not always-on servers)'],
  cells: ['CELLS', 1, 1, 64, 'cells of POOL_SIZE objects; each coordinates itself and gets an equal share of MAX_CONNECTIONS; traffic fills cell 0 first'],
  idleMs: ['IDLE_MS', 60_000, 1_000, 15 * 60_000, 'quiet time before an object closes MongoDB and hibernates'],
  maxInFlight: ['MAX_INFLIGHT', 64, 1, 4096, 'requests one object runs at once before refusing the next (503, overflow)'],
  maxAttempts: ['OVERFLOW_ATTEMPTS', 2, 1, 64, 'objects one request may try before the caller gets 503'],
  hintTtlMs: ['BUSY_HINT_MS', 2_000, 100, 60_000, 'how long the router skips an object that said it is busy'],
  maxConnections: ['MAX_CONNECTIONS', 0, 0, 1_000_000, 'connections per MongoDB node this app may use; pool-0 shares them as leases that grow and shrink with load (0: no budget, 8 per object)'],
  reserveConnections: ['RESERVE_CONNECTIONS', -1, -1, 1_000_000, 'connections per node of MAX_CONNECTIONS kept free for every other client of the cluster (other apps, shells, monitoring, Atlas itself); the pool never leases them (-1: automatic, 5% of MAX_CONNECTIONS and at least 4)'],
  objectConnections: ['OBJECT_CONNECTIONS', 0, 0, 1_000, 'most connections one object may open, its maxPoolSize (0: 8, or up to 100 inside its lease when MAX_CONNECTIONS is set)'],
  replicaSetMembers: ['REPLICA_MEMBERS', 3, 1, 50, 'replica-set members the driver monitors (2 sockets each), for the connection budget'],
};
const RATIO = ['BUSY_RATIO', 0.85, 0.1, 1, 'load (active/limit) at which the router starts skipping an object'] as const;

export interface PoolConfig {
  size: number;
  /** Cells of `size` objects each. */
  cells: number;
  /** Connections per node one cell may use: maxConnections ÷ cells (at least 1), or 0 when unset. */
  cellConnections: number;
  idleMs: number;
  maxInFlight: number;
  maxAttempts: number;
  hintTtlMs: number;
  /** Connections per MongoDB node this app may use; 0 means unset (maxPoolSize 8 per object). */
  maxConnections: number;
  /** Connections per node of maxConnections the pool never leases, for other clients (resolved: never -1). */
  reserveConnections: number;
  /** Most connections one object may open (its maxPoolSize); 0 means automatic. */
  objectConnections: number;
  /** Replica-set members, for the connection budget. */
  replicaSetMembers: number;
  busyRatio: number;
  /** A location hint, or undefined (Cloudflare decides). */
  location: string | undefined;
  warnings: string[];
}

export interface ReadPoolConfigOptions {
  /** Variable prefix. Default 'POOL_'. */
  prefix?: string | undefined;
  /** Defaults to use instead of MEP's. */
  defaults?: Partial<Omit<PoolConfig, 'warnings'>> | undefined;
}

/**
 * Reads `<prefix>SIZE`, `<prefix>IDLE_MS`, `<prefix>MAX_INFLIGHT`, `<prefix>OVERFLOW_ATTEMPTS`,
 * `<prefix>BUSY_HINT_MS`, `<prefix>BUSY_RATIO` and `<prefix>LOCATION` from `env`. Never throws.
 * O(settings).
 */
export function readPoolConfig(env: Record<string, unknown> | object = {}, { prefix = 'POOL_', defaults = {} }: ReadPoolConfigOptions = {}): Readonly<PoolConfig> {
  const vars = env as Record<string, unknown>;
  const warnings: string[] = [];
  const config = { warnings } as PoolConfig;
  for (const [key, [suffix, fallback, min, max]] of Object.entries(INTEGERS) as Array<[IntegerKey, (typeof INTEGERS)[IntegerKey]]>) {
    const name = prefix + suffix;
    const def = defaults[key] ?? fallback;
    const raw = vars?.[name];
    config[key] = def;
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) config[key] = value;
    else warnings.push(`${name}=${JSON.stringify(raw)} is not an integer in ${min}…${max}; using ${def}`);
  }

  const [suffix, fallback, min, max] = RATIO;
  config.busyRatio = defaults.busyRatio ?? fallback;
  const ratioRaw = vars?.[prefix + suffix];
  if (ratioRaw !== undefined && ratioRaw !== null && ratioRaw !== '') {
    const ratio = Number(ratioRaw);
    if (Number.isFinite(ratio) && ratio >= min && ratio <= max) config.busyRatio = ratio;
    else warnings.push(`${prefix + suffix}=${JSON.stringify(ratioRaw)} is not in ${min}…${max}; using ${config.busyRatio}`);
  }

  config.location = defaults.location;
  const location = vars?.[`${prefix}LOCATION`];
  if (location) {
    // 'auto' is resolved by the db client (it measures every region once); the HTTP pool needs a hint.
    if (typeof location === 'string' && (LOCATION_HINTS.includes(location) || location === 'auto')) config.location = location;
    else warnings.push(`${prefix}LOCATION=${JSON.stringify(location)} is not 'auto' or one of ${LOCATION_HINTS.join(', ')}; ignored`);
  }

  // More attempts than objects would only retry the same busy objects.
  config.maxAttempts = Math.min(config.maxAttempts, config.size * config.cells);
  // Each cell's coordinator shares its part of the budget among the cell's objects, so the cells
  // together never pass MAX_CONNECTIONS.
  // MAX_CONNECTIONS is often the node's hard limit, which other clients share: leasing all of it makes the
  // node refuse connections, and refusals used to collapse the adaptive limit (playground, v3 §0.4).
  if (config.reserveConnections < 0) config.reserveConnections = config.maxConnections > 0 ? Math.max(4, Math.ceil(config.maxConnections * 0.05)) : 0;
  config.reserveConnections = Math.min(config.reserveConnections, Math.max(0, config.maxConnections - 1));
  const leasable = config.maxConnections - config.reserveConnections;
  config.cellConnections = config.maxConnections > 0 ? Math.max(1, Math.floor(leasable / config.cells)) : 0;
  const wakeNeed = config.size * 3; // one operation and 2 monitoring sockets per object
  if (config.maxConnections > 0 && config.cells > 1 && config.cellConnections < wakeNeed) {
    warnings.push(`${prefix}MAX_CONNECTIONS ÷ ${prefix}CELLS leaves ${config.cellConnections} connections per cell, under the ${wakeNeed} its ${config.size} objects need to wake; use fewer cells`);
  }
  return Object.freeze(config);
}

export interface PoolConfigRow {
  name: string;
  value: unknown;
  meaning: string;
}

/** The settings as rows for docs and startup logs: var, value, meaning. */
export function describePoolConfig(config: PoolConfig, { prefix = 'POOL_' }: { prefix?: string | undefined } = {}): PoolConfigRow[] {
  const rows: PoolConfigRow[] = (Object.entries(INTEGERS) as Array<[IntegerKey, (typeof INTEGERS)[IntegerKey]]>).map(([key, [suffix, , , , meaning]]) => ({ name: prefix + suffix, value: config[key], meaning }));
  rows.push({ name: prefix + RATIO[0], value: config.busyRatio, meaning: RATIO[4] });
  rows.push({ name: `${prefix}LOCATION`, value: config.location ?? '(none)', meaning: 'where pool objects are created; put it near your MongoDB region' });
  return rows;
}

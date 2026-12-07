// Pool settings from Worker vars, validated. A missing or invalid value falls back to its default and
// is reported in `warnings`, never thrown: a typo in a var must not take production down.

/** Cloudflare location hints: https://developers.cloudflare.com/durable-objects/reference/data-location/ */
export const LOCATION_HINTS = Object.freeze(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me']);

/** key → [var suffix, default, min, max, meaning] */
const INTEGERS = {
  size: ['SIZE', 4, 1, 64, 'most objects that may wake (the pool ceiling, not always-on servers)'],
  idleMs: ['IDLE_MS', 60_000, 1_000, 15 * 60_000, 'quiet time before an object closes MongoDB and hibernates'],
  maxInFlight: ['MAX_INFLIGHT', 64, 1, 4096, 'requests one object runs at once before refusing the next (503, overflow)'],
  maxAttempts: ['OVERFLOW_ATTEMPTS', 2, 1, 64, 'objects one request may try before the caller gets 503'],
  hintTtlMs: ['BUSY_HINT_MS', 2_000, 100, 60_000, 'how long the router skips an object that said it is busy'],
};
const RATIO = ['BUSY_RATIO', 0.85, 0.1, 1, 'load (active/limit) at which the router starts skipping an object'];

/**
 * @typedef {object} PoolConfig
 * @property {number} size
 * @property {number} idleMs
 * @property {number} maxInFlight
 * @property {number} maxAttempts
 * @property {number} hintTtlMs
 * @property {number} busyRatio
 * @property {string | undefined} location   a location hint, or undefined (Cloudflare decides)
 * @property {string[]} warnings
 */

/**
 * Reads `<prefix>SIZE`, `<prefix>IDLE_MS`, `<prefix>MAX_INFLIGHT`, `<prefix>OVERFLOW_ATTEMPTS`,
 * `<prefix>BUSY_HINT_MS`, `<prefix>BUSY_RATIO` and `<prefix>LOCATION` from `env`.
 *
 * @param {Record<string, unknown>} [env]
 * @param {{ prefix?: string, defaults?: Partial<Omit<PoolConfig, 'warnings'>> }} [options]
 * @returns {Readonly<PoolConfig>}
 */
export function readPoolConfig(env = {}, { prefix = 'POOL_', defaults = {} } = {}) {
  const warnings = [];
  const config = {};
  for (const [key, [suffix, fallback, min, max]] of Object.entries(INTEGERS)) {
    const name = prefix + suffix;
    const def = defaults[key] ?? fallback;
    const raw = env?.[name];
    config[key] = def;
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (Number.isInteger(value) && value >= min && value <= max) config[key] = value;
    else warnings.push(`${name}=${JSON.stringify(raw)} is not an integer in ${min}…${max}; using ${def}`);
  }

  const [suffix, fallback, min, max] = RATIO;
  config.busyRatio = defaults.busyRatio ?? fallback;
  const ratioRaw = env?.[prefix + suffix];
  if (ratioRaw !== undefined && ratioRaw !== null && ratioRaw !== '') {
    const ratio = Number(ratioRaw);
    if (Number.isFinite(ratio) && ratio >= min && ratio <= max) config.busyRatio = ratio;
    else warnings.push(`${prefix + suffix}=${JSON.stringify(ratioRaw)} is not in ${min}…${max}; using ${config.busyRatio}`);
  }

  config.location = defaults.location;
  const location = env?.[`${prefix}LOCATION`];
  if (location) {
    if (LOCATION_HINTS.includes(location)) config.location = location;
    else warnings.push(`${prefix}LOCATION=${JSON.stringify(location)} is not one of ${LOCATION_HINTS.join(', ')}; ignored`);
  }

  // More attempts than objects would only retry the same busy objects.
  config.maxAttempts = Math.min(config.maxAttempts, config.size);
  config.warnings = warnings;
  return Object.freeze(config);
}

/** The settings as rows for docs and startup logs: var, value, meaning. */
export function describePoolConfig(config, { prefix = 'POOL_' } = {}) {
  const rows = Object.entries(INTEGERS).map(([key, [suffix, , , , meaning]]) => ({ name: prefix + suffix, value: config[key], meaning }));
  rows.push({ name: prefix + RATIO[0], value: config.busyRatio, meaning: RATIO[4] });
  rows.push({ name: `${prefix}LOCATION`, value: config.location ?? '(none)', meaning: 'where pool objects are created; put it near your MongoDB region' });
  return rows;
}

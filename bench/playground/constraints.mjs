// What the playground emulates, and where each number comes from. Fetched 2026-12-11.
// "doc" = documented by the vendor; "assumed" = not documented, chosen here, and a run parameter.

export const CLOUDFLARE = {
  // https://developers.cloudflare.com/workers/platform/limits/
  isolateMemoryMb: { value: 128, src: 'doc', note: 'per isolate; objects run with a 128 MB V8 heap limit' },
  simultaneousConnections: { value: 6, src: 'doc', note: 'per invocation, only while waiting for headers / connect(); driver maxConnecting is 2, so never reached' },
  subrequestsPerInvocation: { value: 10_000, src: 'doc', note: 'paid plan; not a factor here' },
  // https://developers.cloudflare.com/durable-objects/platform/limits/
  objectSoftRps: { value: 1000, src: 'doc', note: 'soft limit; emerges from CPU here, not enforced' },
  objectSingleThreaded: { value: true, src: 'doc', note: 'each object = its own worker thread (own event loop)' },
  // https://developers.cloudflare.com/durable-objects/observability/troubleshooting/
  overloadedMessages: {
    value: ['Too many requests queued.', 'Too much data queued.', 'Requests queued for too long.', 'Too many requests for the same object within a 10 second window.'],
    src: 'doc',
    note: 'thresholds undocumented: see OVERLOAD below',
  },
  // https://developers.cloudflare.com/durable-objects/best-practices/automatic-retries/
  runtimeRetries: { value: { maxRetries: 4, timeoutMs: 10_000 }, src: 'doc', note: 'only before delivery / unknown delivery; never for .overloaded or errors thrown by the object' },
  // https://developers.cloudflare.com/workers/runtime-apis/rpc/
  rpcMaxBytes: { value: 32 * 1024 * 1024, src: 'doc', note: 'checked per message' },
  rpcSerialization: { value: 'structured clone', src: 'doc', note: 'real structured clone between threads' },
  errorShape: { value: 'name, message and own serializable props survive; .remote set for errors thrown by the object', src: 'doc' },
  // https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
  evictionIdleSec: { value: [70, 140], src: 'doc', note: 'not emulated: objects live for the whole run (sockets keep them alive anyway)' },
};

// Undocumented overload thresholds. Defaults are assumptions; calibrate against Cloudflare runs
// (bench/cloudflare/results) on one configuration and validate on another before trusting them.
export const OVERLOAD = {
  maxQueued: { value: 1000, src: 'assumed', note: 'requests delivered to the object but not yet started' },
  maxQueueAgeMs: { value: 5000, src: 'assumed', note: 'a request that waited longer is refused when it would start' },
};

// One-way latency model, ms (half of a typical RTT). Assumed from public RTT figures, not measured
// from Cloudflare: edit to match your own measurements.
//   user→colo: last mile to the nearest Cloudflare colo; added to the request latency only.
//   colo→DO:   Worker isolate in that colo calling a Durable Object placed in SIN (locationHint apac).
//   DO→Atlas:  set on the MongoDB side (m0.mjs --rtt-ms), Cloudflare SIN ↔ AWS ap-southeast-1.
export const REGIONS = {
  sin: { userMs: 3, toObjectMs: 0.5, jitterMs: 0.3, note: 'Singapore user, SIN colo, object in SIN' },
  bom: { userMs: 8, toObjectMs: 30, jitterMs: 3, note: 'Mumbai user, BOM colo → SIN (~60 ms RTT)' },
  del: { userMs: 10, toObjectMs: 40, jitterMs: 4, note: 'Delhi user, DEL colo → SIN (~80 ms RTT)' },
  maa: { userMs: 8, toObjectMs: 18, jitterMs: 2, note: 'Chennai user, MAA colo → SIN (~36 ms RTT)' },
};

// Atlas free tier (M0), https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/
export const ATLAS_M0 = {
  maxConnections: { value: 500, src: 'doc', note: 'per-node vs per-cluster not stated; emulated per node (mongod --maxConns)' },
  opsPerSec: { value: 100, src: 'doc', note: 'cluster-wide; over it: 1 s cooldown on the connection, its queued ops first' },
  transferPer7Days: { value: '10 GB in + 10 GB out', src: 'doc', note: 'not emulated; the runner reports bytes' },
  storage: { value: '0.5 GB', src: 'doc' },
};

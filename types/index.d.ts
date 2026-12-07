/// <reference types="@cloudflare/workers-types" />
// Type declarations for mongo-edge-pool. The source is plain JavaScript (ES modules) with JSDoc.

// ── Worker side ────────────────────────────────────────────────────────────────────────────────

export interface CreatePoolOptions {
  /** Most objects that may wake (the pool ceiling). Default 4. */
  size?: number;
  /** Objects one request may try before the caller gets the last 503. Default 2. */
  maxAttempts?: number;
  /** Load (active/limit) at which the router starts skipping an object. Default 0.85. */
  busyRatio?: number;
  /** How long a busy hint is trusted, in ms. Default 2000. */
  hintTtlMs?: number;
  /** Location hint for new objects; put them near your MongoDB region. */
  location?: DurableObjectLocationHint | string;
  /** Object names are `${prefix}-0`, `${prefix}-1`, … Default 'pool'. */
  prefix?: string;
}

export interface WarmResult {
  index: number;
  status: number;
  ms: number;
  error?: string;
}

export interface Pool {
  readonly size: number;
  /** Routes a request into the pool with progressive overflow. */
  fetch(request: Request): Promise<Response>;
  /** A named object outside the pool (an admin lane, a single writer). */
  object(name: string): DurableObjectStub;
  /** The stub of pool object `index`. */
  stub(index: number): DurableObjectStub;
  /** Removes the pool's internal headers from a response. */
  strip(response: Response): Response;
  /** Wakes every pool object (and its connection), e.g. before a traffic spike. */
  warm(url?: string): Promise<WarmResult[]>;
}

export function createPool(namespace: DurableObjectNamespace, options?: CreatePoolOptions): Pool;

// ── Durable Object side ────────────────────────────────────────────────────────────────────────

export type PoolHostEvent = { type: 'closed' } | { type: 'close-failed'; error: unknown };

export interface CreatePoolHostOptions<T> {
  /** Opens the database client (for example `new MongoClient(uri, edgeClientOptions())` + connect). */
  open: () => Promise<T>;
  /** Closes it (for example `client.close()` or `mongoose.disconnect()`). */
  close: (client: T) => Promise<void> | void;
  /** Quiet time before the connection is closed so the object can hibernate. Default 60000. */
  idleMs?: number;
  /** Requests run at once before the next one is refused with 503. Default 64. */
  maxInFlight?: number;
  /** JSON body of a refusal, in your API's error format. */
  busyBody?: (info: { active: number; limit: number; request: Request }) => unknown;
  /** Add Server-Timing entries (object;dur, queue;dur). Default true. */
  timing?: boolean;
  onEvent?: (event: PoolHostEvent) => void;
}

export interface PoolHostStats {
  /** Requests and counted work running now. */
  active: number;
  /** The in-flight limit (maxInFlight). */
  limit: number;
  /** An idle close is scheduled. */
  idleTimerArmed: boolean;
  /** An idle close is running. */
  closing: boolean;
  connection: ConnectionStats;
}

export interface PoolHost<T> {
  /** The open client (opens it on demand). */
  client(): Promise<T>;
  /** Serves one request: waits for a close in progress, applies admission, runs the handler. */
  serve(request: Request, handler: (client: T) => Promise<Response>, options?: { admit?: boolean }): Promise<Response>;
  /** Runs counted non-request work (alarms, RPC methods) with the client. */
  run<R>(fn: (client: T) => Promise<R>): Promise<R>;
  /** Closes the connection now; it reopens on the next use. */
  close(): Promise<void>;
  stats(): PoolHostStats;
}

export function createPoolHost<T>(options: CreatePoolHostOptions<T>): PoolHost<T>;

// ── Configuration ──────────────────────────────────────────────────────────────────────────────

export interface PoolConfig {
  size: number;
  idleMs: number;
  maxInFlight: number;
  maxAttempts: number;
  hintTtlMs: number;
  busyRatio: number;
  location: string | undefined;
  warnings: string[];
}

export const LOCATION_HINTS: readonly string[];

export function readPoolConfig(env?: Record<string, unknown>, options?: { prefix?: string; defaults?: Partial<Omit<PoolConfig, 'warnings'>> }): Readonly<PoolConfig>;

export function describePoolConfig(config: PoolConfig, options?: { prefix?: string }): Array<{ name: string; value: unknown; meaning: string }>;

// ── MongoDB ────────────────────────────────────────────────────────────────────────────────────

export interface ConnectionStats {
  open: boolean;
  /** Times the client was opened. */
  opens: number;
  /** Times an open client was closed. */
  closes: number;
}

export interface Connection<T> {
  get(): Promise<T>;
  close(): Promise<void>;
  readonly isOpen: boolean;
  stats(): ConnectionStats;
}

export function createConnection<T>(options: { open: () => Promise<T>; close: (client: T) => Promise<void> | void }): Connection<T>;

/** MongoClient options for a client owned by a Durable Object. Any option can be overridden. */
export function edgeClientOptions<O extends Record<string, unknown> = Record<string, unknown>>(
  overrides?: O
): {
  appName: string;
  maxPoolSize: number;
  minPoolSize: number;
  maxIdleTimeMS: number;
  maxConnecting: number;
  waitQueueTimeoutMS: number;
  serverSelectionTimeoutMS: number;
  connectTimeoutMS: number;
  socketTimeoutMS: number;
  retryWrites: boolean;
  retryReads: boolean;
} & O;

// ── Building blocks ────────────────────────────────────────────────────────────────────────────

export const LOAD_HEADER: 'x-edge-pool-load';
export const BUSY_HEADER: 'x-edge-pool-busy';

export interface OverflowRouter {
  readonly size: number;
  order(): number[];
  observe(index: number, response: Response): boolean;
}

export function createOverflowRouter(options: { size: number; busyRatio?: number; hintTtlMs?: number; now?: () => number }): OverflowRouter;

export function routeWithOverflow(
  request: Request,
  options: { router: OverflowRouter; stub: (index: number) => { fetch(request: Request): Promise<Response> }; maxAttempts?: number }
): Promise<Response>;

export function busyResponse(options: { active: number; limit: number; requestId?: string | null; body?: unknown }): Response;
export function withLoad(response: Response, active: number, limit: number): Response;
export function stripPoolHeaders(response: Response): Response;
export function parseLoad(value: string | null | undefined): { active: number; limit: number } | null;

export interface IdleShutdown {
  ready(): Promise<void>;
  begin(): void;
  end(): void;
  run<R>(fn: () => Promise<R>): Promise<R>;
  readonly active: number;
  stats(): { active: number; armed: boolean; closing: boolean; closes: number };
}

export function createIdleShutdown(options: {
  idleMs: number;
  close: () => Promise<void>;
  jitterRatio?: number;
  onError?: (error: unknown) => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
}): IdleShutdown;

export function startClock(): number;
export function elapsed(start: number): number;
export function withServerTiming(response: Response, entries: Array<string | null | undefined | false>): Response;
export function objectLocation(fetcher?: typeof fetch): string | null;
export function resetObjectLocation(): void;

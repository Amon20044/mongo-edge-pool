/** Errors the edge client throws. All extend {@link MongoEdgeError}, so one `instanceof` catches them. */
import type { Payload, WireError } from './protocol.js';

export class MongoEdgeError extends Error {
  /** The server or driver error code, when there is one (for example 11000 for a duplicate key). */
  readonly code: number | string | undefined;
  readonly codeName: string | undefined;
  /** MongoDB error labels, for example 'TransientTransactionError'. */
  readonly errorLabels: string[];
  /** Other fields of the original error (keyValue, writeErrors, …), decoded. */
  readonly details: Record<string, unknown>;

  constructor(message: string, { name = 'MongoEdgeError', code, codeName, errorLabels = [], details = {} }: { name?: string; code?: number | string | undefined; codeName?: string | undefined; errorLabels?: string[] | undefined; details?: Record<string, unknown> } = {}) {
    super(message);
    this.name = name;
    this.code = code;
    this.codeName = codeName;
    this.errorLabels = errorLabels;
    this.details = details;
  }

  /** True when the error has a MongoDB label. */
  hasErrorLabel(label: string): boolean {
    return this.errorLabels.includes(label);
  }

  /** Rebuilds an error that crossed from the pool object. */
  static fromWire(error: WireError, decode: (p: Payload) => unknown): MongoEdgeError {
    let details: Record<string, unknown> = {};
    try {
      if (error.details) details = decode(error.details) as Record<string, unknown>;
    } catch {
      // details are best effort
    }
    return new MongoEdgeError(error.message, { name: error.name, code: error.code, codeName: error.codeName, errorLabels: error.errorLabels ?? [], details });
  }
}

/** Every object that was tried was full and refused before running anything. Safe to retry later. */
export class MongoEdgeBusyError extends MongoEdgeError {
  /** A Retry-After hint, in ms. */
  readonly retryAfterMs: number;
  readonly status: 503 = 503;

  constructor(message: string, retryAfterMs: number, reason: string) {
    super(message, { name: 'MongoEdgeBusyError', codeName: reason });
    this.retryAfterMs = retryAfterMs;
  }
}

/** The request's time budget ran out before an answer arrived. A write may or may not have run. */
export class MongoEdgeTimeoutError extends MongoEdgeError {
  constructor(message: string) {
    super(message, { name: 'MongoEdgeTimeoutError' });
  }
}

/** Flattens any thrown value into a {@link WireError}. O(size of the error). */
export function toWire(error: unknown, encode: (v: unknown) => Payload): WireError {
  if (!error || typeof error !== 'object') return { name: 'Error', message: String(error) };
  const e = error as Record<string, unknown> & { name?: unknown; message?: unknown; code?: unknown; codeName?: unknown; errorLabels?: unknown; errorLabelSet?: unknown };
  const labels = Array.isArray(e.errorLabels) ? (e.errorLabels as string[]) : e.errorLabelSet instanceof Set ? [...(e.errorLabelSet as Set<string>)] : undefined;
  const rest: Record<string, unknown> = {};
  for (const key of ['keyValue', 'keyPattern', 'writeErrors', 'writeConcernError', 'result', 'errInfo']) {
    if (key in e && e[key] !== undefined) rest[key] = e[key];
  }
  let details: Payload | undefined;
  try {
    details = Object.keys(rest).length ? encode(rest) : undefined;
  } catch {
    details = undefined;
  }
  return {
    name: typeof e.name === 'string' ? e.name : 'Error',
    message: typeof e.message === 'string' ? e.message : String(error),
    code: typeof e.code === 'number' || typeof e.code === 'string' ? e.code : undefined,
    codeName: typeof e.codeName === 'string' ? e.codeName : undefined,
    errorLabels: labels,
    details,
  };
}

/**
 * One owner per isolate for a MongoDB client kept at isolate scope.
 *
 * Cloudflare can run several Durable Objects of one class in the same isolate, and every socket
 * belongs to the object that opened it ("Cannot perform I/O on behalf of a different Durable
 * Object"). A client created once per isolate (a module-level Mongoose connection, an app loaded
 * once) must therefore be used by one object only: the first object that asks becomes the owner,
 * and the others forward their work to it over RPC.
 *
 *   const owner = createIsolateOwner();
 *   // in the object:
 *   const ownerId = owner.claim(this.ctx.id.toString());     // null: this object owns the client
 *   if (ownerId) return forwardHop(hops, () => ns.get(ns.idFromString(ownerId)).serveFor(request, hops + 1), refuse);
 *   // in the idle-shutdown close callback, after the client is closed:
 *   owner.release(this.ctx.id.toString());
 *
 * `release` matters for scale to zero: once the owner has closed its client and gone quiet, the
 * next object that wakes in this isolate becomes the owner itself instead of waking the old one.
 * A forwarded call can still reach an owner that was evicted and woke in another isolate, where a
 * different object owns the client: that object forwards again, at most MAX_FORWARD_HOPS times in
 * all, and then the call is refused (the busy response) rather than run on sockets it does not own.
 *
 * O(1) time and memory.
 */
export interface IsolateOwner {
  /** Claims the client for `id` if nobody holds it. Returns null when `id` is the owner, else the owner's id. */
  claim(id: string): string | null;
  /** Gives the client up if `id` holds it (after closing it). A no-op for any other id. */
  release(id: string): void;
  /** The current owner's id, or null. */
  readonly owner: string | null;
}

/** Most forwards one call may take before it is refused instead of run where it is. */
export const MAX_FORWARD_HOPS = 3;

/** One owner per isolate: create it once at module scope, next to the client it guards. */
export function createIsolateOwner(): IsolateOwner {
  let owner: string | null = null;
  return {
    claim(id: string): string | null {
      if (typeof id !== 'string' || id === '') throw new TypeError('claim(id): id must be a non-empty string');
      if (owner === null) owner = id;
      return owner === id ? null : owner;
    },
    release(id: string): void {
      if (owner === id) owner = null;
    },
    get owner(): string | null {
      return owner;
    },
  };
}

/**
 * The forwarding rule in one place: `forward()` while `hops` is below MAX_FORWARD_HOPS (pass the
 * hop count the call arrived with, 1 for the first forward), else `refuse()`.
 */
export function forwardHop<T>(hops: number, forward: () => T, refuse: () => T): T {
  return Number.isSafeInteger(hops) && hops >= 0 && hops < MAX_FORWARD_HOPS ? forward() : refuse();
}

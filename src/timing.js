// Server-Timing helpers. The pool adds:
//
//   edge;dur=…;desc="pool-1"   the whole request in the Worker, and the object that answered
//   overflow;desc="2"          a busy object refused the request and another one ran it
//   object;dur=…;desc="SIN"    inside the Durable Object, and the Cloudflare location it runs in
//   queue;dur=…                waited for an idle close of the connection to finish
//
// Workers clocks advance only across I/O, so CPU-only work shows as 0.

const round = (ms) => Math.max(0, Math.round(ms * 10) / 10);

/** A start mark for elapsed(). */
export const startClock = () => performance.now();

/** Milliseconds since a startClock() mark, rounded to 0.1 ms. */
export const elapsed = (start) => round(performance.now() - start);

/**
 * A copy of `response` with `entries` appended to its Server-Timing header (falsy entries skipped).
 * @param {Response} response
 * @param {Array<string | null | undefined | false>} entries
 */
export function withServerTiming(response, entries) {
  const value = entries.filter(Boolean).join(', ');
  if (!value) return response;
  const headers = new Headers(response.headers);
  const existing = headers.get('server-timing');
  headers.set('server-timing', existing ? `${existing}, ${value}` : value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// Where this Durable Object runs. An object is placed once (a location hint only guides it) and stays
// there, and its distance to MongoDB is paid on every query, so it belongs in the timing. Learned once
// per isolate from Cloudflare's trace endpoint, without delaying any request.
let colo = null;
let learning = null;

/**
 * The Cloudflare location of this isolate (e.g. "SIN") once known, else null. The first call starts
 * learning it in the background.
 * @param {typeof fetch} [fetcher]
 */
export function objectLocation(fetcher = fetch) {
  if (colo || learning) return colo;
  learning = fetcher('https://www.cloudflare.com/cdn-cgi/trace')
    .then((response) => response.text())
    .then((text) => {
      colo = /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? null;
    })
    .catch(() => {})
    .finally(() => {
      if (!colo) learning = null; // try again on a later call
    });
  return colo;
}

/** Forgets the learned location (tests). */
export function resetObjectLocation() {
  colo = null;
  learning = null;
}

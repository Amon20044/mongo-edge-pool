// Server-Timing helpers. The pool adds:
//
//   edge;dur=…;desc="pool-1"   the whole request in the Worker, and the object that answered
//   overflow;desc="2"          a busy object refused the request and another one ran it
//   object;dur=…;desc="SIN"    inside the Durable Object, and the Cloudflare location it runs in
//   queue;dur=…                waited for an idle close of the connection to finish
//
// Workers clocks advance only across I/O, so CPU-only work shows as 0.

const round = (ms: number): number => Math.max(0, Math.round(ms * 10) / 10);

/** A start mark for elapsed(). O(1). */
export const startClock = (): number => performance.now();

/** Milliseconds since a startClock() mark, rounded to 0.1 ms. O(1). */
export const elapsed = (start: number): number => round(performance.now() - start);

/** A Server-Timing entry, or a falsy value to skip it. */
export type TimingEntry = string | null | undefined | false;

/**
 * A copy of `response` with `entries` appended to its Server-Timing header (falsy entries skipped).
 * O(headers).
 */
export function withServerTiming(response: Response, entries: readonly TimingEntry[]): Response {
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
let colo: string | null = null;
let learning: Promise<void> | null = null;
/** After a failed lookup, the next one waits until this time (one try per minute at most). */
let retryAt = 0;

/** A fetch function, as the global `fetch` or a test double. */
export type Fetcher = (input: string) => Promise<{ text(): Promise<string> }>;

/**
 * The Cloudflare location of this isolate (for example "SIN") once known, else null. The first call
 * starts learning it in the background. O(1).
 */
export function objectLocation(fetcher: Fetcher = fetch): string | null {
  if (colo || learning || Date.now() < retryAt) return colo;
  learning = fetcher('https://www.cloudflare.com/cdn-cgi/trace')
    .then((response) => response.text())
    .then((text) => {
      colo = /^colo=([A-Z]{3})$/m.exec(text)?.[1] ?? null;
    })
    .catch(() => {})
    .finally(() => {
      if (!colo) {
        learning = null; // try again later, at most once a minute
        retryAt = Date.now() + 60_000;
      }
    });
  return colo;
}

/** Forgets the learned location (tests). */
export function resetObjectLocation(): void {
  colo = null;
  learning = null;
  retryAt = 0;
}

/**
 * The Cloudflare location of this isolate, awaited (for probes and stats). Learned once per isolate
 * from Cloudflare's trace endpoint. Outside Cloudflare's runtime (tests, Node.js) it returns null
 * without any network request.
 */
export async function whereAmI(fetcher: Fetcher = fetch): Promise<string | null> {
  if (colo) return colo;
  if ((globalThis as { navigator?: { userAgent?: string } }).navigator?.userAgent !== 'Cloudflare-Workers') return null;
  objectLocation(fetcher);
  await learning?.catch(() => undefined);
  return colo;
}

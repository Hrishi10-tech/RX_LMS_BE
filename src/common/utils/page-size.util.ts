/**
 * Clamp a caller-supplied `?take=` into a sane page size.
 *
 * Every list endpoint reads `take` straight off the query string. Uncapped,
 * `?take=100000` returns the whole table in one response — which is fine on a
 * demo database and is how a list endpoint turns into a denial-of-service on a
 * real one: the query, the JSON serialisation and the client's parse all scale
 * with whatever number the caller typed.
 *
 * `requests.controller.ts` already did `Math.min(parseInt(take), 200)` inline.
 * This is that, shared, so the other ten list endpoints stop being the
 * exception — and so the limit is stated in one place rather than
 * rediscovered per controller.
 *
 * Returns `undefined` for a missing or unparseable value, which every caller
 * already treats as "use the service's own default". A zero or negative take
 * is nonsense rather than "unlimited", so it falls back the same way.
 */
const MAX_PAGE_SIZE = 200;

export function parseTake(raw: unknown, max: number = MAX_PAGE_SIZE): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(n, max);
}


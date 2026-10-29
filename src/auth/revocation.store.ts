/**
 * In-memory revocation set, on its own so the socket auth check can read it
 * without importing AuthService (which imports the socket gateway — the two
 * imports went round in a circle and broke two test suites).
 */

// In-memory revocation set. Keys are JWT IDs (jti); when present here, the
// token is considered invalidated. Entries auto-expire after the token's TTL
// (7 days) — we trim on lookup to keep the set bounded.
// In a multi-instance deployment this would move to Redis; for the single-process
// dev/staging setup we run today, in-memory is acceptable.
export const revokedJti = new Map<string, number>(); // jti -> expiresAtEpochMs

export function isRevoked(jti: string | undefined): boolean {
  if (!jti) return false;
  const exp = revokedJti.get(jti);
  if (!exp) return false;
  if (Date.now() > exp) { revokedJti.delete(jti); return false; }
  return true;
}

export function revokeJti(jti: string, expiresAtSec: number) {
  revokedJti.set(jti, expiresAtSec * 1000);
}

/** Drop entries whose token has expired anyway; lookups alone never reached most of them. */
export function pruneRevoked(now = Date.now()) {
  for (const [jti, exp] of revokedJti) if (now > exp) revokedJti.delete(jti);
}


/**
 * The session kill-switch, in one place.
 *
 * `sessionsValidFrom` is bumped on deactivate, delete and password reset, and
 * every token minted before it is dead. That rule was written out three times
 * — the JWT strategy, the refresh path, and the socket handshake — and all
 * three compared the two values at DIFFERENT RESOLUTIONS:
 *
 *     payload.iat * 1000 < new Date(user.sessionsValidFrom).getTime()
 *
 * `iat` is a JWT claim in whole seconds, floored. `sessionsValidFrom` carries
 * milliseconds. So a token minted at 12:00:00.900 has iat 12:00:00, and a
 * cutoff stamped 12:00:00.750 — 150ms EARLIER than the token — reads as later
 * and the token is thrown out. The user is told to sign in again while holding
 * a token that was issued after the cutoff.
 *
 * In practice this bites right after a password reset, and on any account
 * whose first sign-in lands in the same second it was created.
 *
 * Fix: compare seconds to seconds. The cutoff is floored to the same unit the
 * claim uses, so a token minted within the cutoff's own second is honoured —
 * which is all that second can be said to mean — and anything from an earlier
 * second is still rejected.
 */
export function isSessionRevoked(
  iat: number | undefined,
  sessionsValidFrom: Date | string | null | undefined,
): boolean {
  if (!iat || !sessionsValidFrom) return false;
  const cutoff = new Date(sessionsValidFrom).getTime();
  if (Number.isNaN(cutoff)) return false;
  return iat < Math.floor(cutoff / 1000);
}

import { JwtService } from '@nestjs/jwt';
import { Socket } from 'socket.io';
import { isRevoked } from '../../auth/revocation.store';
import { isSessionRevoked } from '../../auth/session-validity.util';

export interface SocketAuthResult {
  ok: true;
  userId: string;
}
export interface SocketAuthFailure {
  ok: false;
  reason: string;
}
export type SocketAuthOutcome = SocketAuthResult | SocketAuthFailure;

/**
 * Verifies the JWT a client sends in `auth.token`. Identity is always derived
 * from the JWT's `sub` claim — never from a client-supplied `userId`. No
 * anonymous or spoofable connections.
 *
 * `query.token` is deliberately NOT accepted. A token in the query string
 * lands in the URL of the polling transport, and URLs are what proxies, load
 * balancers and access logs write down — a live bearer token in a log file.
 * The only client (SocketContext) sends it in `auth`.
 */
export async function verifySocketAuth(
  socket: Socket,
  jwtService: JwtService,
  // Optional so existing callers/tests keep working, but ALWAYS pass it in
  // production: without it the account checks below are skipped.
  prisma?: { user: { findUnique: (args: any) => Promise<any> } },
): Promise<SocketAuthOutcome> {
  const token = socket.handshake.auth?.token as string | undefined;

  if (!token) {
    return { ok: false, reason: 'Missing auth token' };
  }

  let payload: any;
  try {
    payload = await jwtService.verifyAsync(token);
  } catch {
    return { ok: false, reason: 'Invalid or expired token' };
  }

  // Only ACCESS tokens may open a socket. A refresh token must never grant a
  // live connection — it has a 7-day TTL and a different blast radius. (Once
  // refresh tokens are signed with JWT_REFRESH_SECRET this verifyAsync would
  // already reject them, but keep the explicit type guard as defence-in-depth.)
  if (payload?.type && payload.type !== 'access') {
    return { ok: false, reason: 'Wrong token type' };
  }

  const userId = payload?.sub;
  if (!userId) {
    return { ok: false, reason: 'Token missing subject' };
  }

  // A logged-out token must not open a socket. The HTTP guard consults the
  // revocation list; this path did not, so a token invalidated by logout still
  // bought a live connection until it expired.
  if (isRevoked(payload.jti)) {
    return { ok: false, reason: 'Token has been revoked' };
  }

  // Account checks. Previously this verified ONLY the signature — so a token
  // belonging to a deleted or deactivated user still opened a socket and kept
  // receiving messages and presence updates, even though every HTTP request
  // with the same token was correctly refused. (Observed live: a session from
  // before a database reseed connected happily as a user id that no longer
  // existed.) These mirror the HTTP JwtStrategy exactly.
  if (prisma) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, isActive: true, deletedAt: true, sessionsValidFrom: true },
    });
    if (!user) return { ok: false, reason: 'Account no longer exists' };
    if (user.deletedAt) return { ok: false, reason: 'Account no longer exists' };
    if (user.isActive === false) return { ok: false, reason: 'Account is deactivated' };
    // Session kill-switch: tokens minted before sessionsValidFrom (bumped on
    // deactivate / delete / password reset) are dead everywhere, sockets too.
    if (isSessionRevoked(payload.iat, user.sessionsValidFrom)) {
      return { ok: false, reason: 'Session has been invalidated — please sign in again' };
    }
  }

  return { ok: true, userId };
}

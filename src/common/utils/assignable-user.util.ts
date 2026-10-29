/**
 * The filter every USER-SELECTION query must carry.
 *
 * A deactivated account (isActive: false) can't sign in, so anything that
 * *assigns* work to a person, or offers them as a choice, has to exclude them —
 * otherwise you get an indent whose responsible person can never act on it, a
 * chat with someone who will never read it, or an asset in the custody of an
 * account that no longer exists in practice. Notifications addressed to them
 * pile up unread forever.
 *
 * `deletedAt` is NOT included: User is in SOFT_DELETE_MODELS, so the Prisma
 * middleware already injects `deletedAt: null` on every read.
 *
 * Deliberately NOT for:
 *   - authentication lookups — login checks isActive itself so it can say
 *     "your account has been deactivated" instead of "invalid credentials",
 *     which is the difference between a user calling IT and a user retrying
 *     their password forever;
 *   - reads of HISTORICAL attribution — who approved a past indent must keep
 *     rendering after they leave, or the audit trail develops holes.
 *
 * Use it for the forward-looking act of picking someone.
 */
export const ASSIGNABLE_USER = { isActive: true } as const;

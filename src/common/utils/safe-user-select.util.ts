import { Prisma } from '@prisma/client';

/**
 * Every User scalar column EXCEPT `password`. Spread into a Prisma `select`
 * wherever a User relation is serialized into an HTTP response, so the bcrypt
 * hash never leaves the server.
 *
 * Why this is needed: there is NO global ClassSerializerInterceptor / `@Exclude`
 * in this app — the only response interceptor (TransformInterceptor) is a
 * pass-through that merely unwraps Prisma.Decimal. So any
 * `include: { <userRelation>: true }` (no select) ships the password hash
 * straight to the client. Use this constant — or a narrower hand-written
 * select — instead of `true` for any user relation that reaches a response.
 *
 * Keep the field list in sync with the User model in schema.prisma.
 */
export const SAFE_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  departmentId: true,
  isOnline: true,
  lastSeen: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} satisfies Prisma.UserSelect;

/**
 * The signed-in user's OWN record, as returned by POST /auth/login and
 * GET /users/me.
 *
 * Separate from SAFE_USER_SELECT (which describes a user appearing as someone
 * else's relation) and from stripUserSecrets (a credential denylist that
 * deliberately keeps the visiblePassword provenance, because the user-admin
 * page renders it).
 *
 * Both of those paths previously returned the whole row, so every sign-in
 * shipped the account's security state to the client: failedLoginAttempts,
 * lockedUntil, lastFailedLoginAt, sessionsValidFrom, deletedAt, and the
 * visiblePassword* provenance that says whether an admin holds a readable copy
 * of this person's password. Nothing in the frontend reads any of it. It is
 * the caller's own record so nothing leaked between accounts, but there is no
 * reason to publish an account's lockout counters to the browser, and the
 * provenance fields describe how the password is held rather than who the user
 * is.
 *
 * An allowlist, so a column added to the User model is absent until someone
 * decides it belongs here — the failure mode of a denylist is silent
 * publication, and that is the one being fixed.
 */
export const AUTH_USER_SELECT = {
  id: true,
  email: true,
  name: true,
  role: true,
  departmentId: true,
  department: { select: { id: true, name: true, parentId: true } },
  labId: true,
  adminDepartments: {
    select: { departmentId: true, department: { select: { id: true, name: true } } },
  },
  isActive: true,
  isViewOnly: true,
  deactivatedAt: true,
  financePromotedAt: true,
  isOnline: true,
  lastSeen: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

/**
 * The same projection applied to a row that is ALREADY loaded.
 *
 * login() has to fetch the whole row to compare the bcrypt hash, so re-querying
 * it through AUTH_USER_SELECT would be a second round trip for data already in
 * hand. Picking from the one list keeps the two paths identical — a field added
 * above appears in both, or in neither.
 */
export function toAuthUser<T extends Record<string, any>>(user: T): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of Object.keys(AUTH_USER_SELECT)) {
    if (key in user) out[key] = (user as any)[key];
  }
  return out;
}

/**
 * Remove every credential column from a User row before it goes into an HTTP
 * response.
 *
 * Why this exists as a helper rather than a destructure: the codebase had six
 * separate `const { password, ...rest } = user` sites (auth.service and five in
 * users.service). One secret column, six hand-written strips — already fragile,
 * and adding the five `visiblePassword*` columns would have made it six places
 * to remember six names. Missing one would ship a user's readable password to
 * whoever called that endpoint.
 *
 * So the list lives here once. Anything added to SECRET_USER_FIELDS is stripped
 * everywhere at the same time.
 *
 * This is a *response* filter, not a substitute for a narrow Prisma `select`.
 * SAFE_USER_SELECT is still the right tool when a User is pulled in as a
 * relation — an allowlist that never fetches the secrets beats a denylist that
 * fetches and then drops them. Use this for the paths that legitimately load a
 * whole user row (they need the hash to compare, or they just wrote it).
 */

/**
 * Every column on User that must not reach a client.
 *
 * `password` is the bcrypt hash. The `visiblePassword*` trio is the AES-GCM
 * envelope of the readable password: ciphertext is useless without
 * VAULT_SECRET_KEY, but shipping it hands an attacker the half they can grind
 * offline, so it stays server-side too. Only the dedicated, role-gated,
 * audit-logged reveal endpoint ever decrypts one.
 *
 * `visiblePasswordSetByName`, `visiblePasswordSetAt` and
 * `visiblePasswordSelfChangedAt` are NOT secrets — they are the provenance the
 * users page renders — so they are intentionally absent from this list.
 */
const SECRET_USER_FIELDS = [
  'password',
  'visiblePasswordEnc',
  'visiblePasswordIv',
  'visiblePasswordAuthTag',
] as const;

type Secret = (typeof SECRET_USER_FIELDS)[number];

/**
 * Returns a shallow copy of `user` with the credential columns removed.
 *
 * Accepts (and returns) null/undefined untouched so callers can pass a
 * `findUnique` result straight through without a null check of their own.
 */
export function stripUserSecrets<T extends Record<string, any>>(user: T): Omit<T, Secret>;
export function stripUserSecrets<T extends Record<string, any>>(
  user: T | null | undefined,
): Omit<T, Secret> | null | undefined;
export function stripUserSecrets<T extends Record<string, any>>(user: T | null | undefined) {
  if (user === null || user === undefined) return user;
  const copy: Record<string, any> = { ...user };
  for (const field of SECRET_USER_FIELDS) delete copy[field];
  return copy;
}

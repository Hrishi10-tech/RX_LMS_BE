import type { PrismaClient } from '@prisma/client';

/**
 * The id of the live account with this email, compared exactly but ignoring
 * case and surrounding spaces.
 *
 * Prisma's `equals` with `mode: 'insensitive'` compiles to Postgres ILIKE and
 * does not escape the pattern, so `%` and `_` in the typed address were
 * wildcards: signing in as `%@rhythmrx.ai` with the right password logged into
 * whichever account matched first. That turned one login attempt into a
 * password guess against every account, and landed the lockout strikes on
 * people who never typed anything. `lower(btrim(...))` is the same key the
 * unique email index uses, so this is an exact match that uses that index.
 */
export async function findLiveUserIdByEmail(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  email: string,
): Promise<string | null> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "User"
     WHERE lower(btrim(email)) = lower(btrim(${String(email ?? '')}))
       AND "deletedAt" IS NULL
     LIMIT 1`;
  return rows[0]?.id ?? null;
}

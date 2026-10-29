import { Logger } from '@nestjs/common';

/**
 * Finance, Procurement and Inventory are roles AND departments (26 Oct).
 *
 * The people in them work for every department, so their user records carry
 * no department and every org-wide rule keeps working exactly as before. But
 * they have needs of their own — Anushiya wants a book and a pen — and those
 * belong to their own team, not to whichever department they last served. So
 * each of these roles has a home department they raise their own requests and
 * indents under, approved by that department's admin like any other.
 *
 * Associate Finance sits in Finance.
 *
 * Kept off the user record on purpose: a department on an Associate Finance
 * record would have let them open every Finance indent ("it's your own
 * department"), and the rule is that they see only what Finance sends them.
 */
export const ROLE_HOME: Record<string, { key: string; name: string }> = {
  FINANCE: { key: 'FINANCE', name: 'Finance' },
  ASSOCIATE_FINANCE: { key: 'FINANCE', name: 'Finance' },
  PROCUREMENT: { key: 'PROCUREMENT', name: 'Procurement' },
  INVENTORY: { key: 'INVENTORY', name: 'Inventory' },
};

const HOMES = [...new Map(Object.values(ROLE_HOME).map((h) => [h.key, h])).values()];
const normalise = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Make sure each home department exists and is marked. Adopts an existing
 * department of the same name rather than creating a duplicate — two
 * "Finance" departments cannot be told apart on screen. Run at start-up and
 * after a restore, so an older backup or a fresh database heals itself.
 */
export async function ensureRoleHomeDepartments(prisma: any, logger?: Logger): Promise<void> {
  const all: Array<{ id: string; name: string; roleHome: string | null }> =
    await prisma.department.findMany({ select: { id: true, name: true, roleHome: true } });
  for (const home of HOMES) {
    if (all.some((d) => d.roleHome === home.key)) continue;
    const same = all.find((d) => !d.roleHome && normalise(d.name) === normalise(home.name));
    try {
      if (same) {
        await prisma.department.update({ where: { id: same.id }, data: { roleHome: home.key } });
        logger?.log(`Department "${same.name}" is now the home of the ${home.key} role.`);
      } else {
        await prisma.department.create({ data: { name: home.name, roleHome: home.key } });
        logger?.log(`Created the "${home.name}" department for the ${home.key} role.`);
      }
    } catch (e: any) {
      // Another start-up got there first (unique roleHome) — nothing to do.
      if (e?.code !== 'P2002') throw e;
    }
  }
}

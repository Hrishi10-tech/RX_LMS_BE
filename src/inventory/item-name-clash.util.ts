import { PrismaClient } from '@prisma/client';

/**
 * One definition of "an item with this name already exists here".
 *
 * Two paths create inventory items — the Add Item form and the spreadsheet
 * importer — and only the form checked. The importer called create()
 * unconditionally, so re-uploading a sheet produced a second copy of every row
 * in it, a third upload a third copy, and nothing complained. That is how one
 * instance reached 163 duplicated names across 961 of its 1,126 rows, one part
 * existing 23 times.
 *
 * The rule itself was never in doubt — the form had it right, and its comment
 * spelled out why: same trimmed name in the same department is a duplicate,
 * while the SAME name in a DIFFERENT department is legitimate (two departments
 * may each stock their own generically-named consumables). The bug was that
 * the rule lived inside one caller instead of somewhere both could reach, so
 * the second path silently grew up without it.
 *
 * Returns the offending row rather than throwing: the form wants to reject the
 * request outright, the importer wants to skip one row and carry on with the
 * rest of the file. Each caller decides.
 */
export async function findItemNameClash(
  prisma: Pick<PrismaClient, 'inventoryItem'>,
  name: string,
  departmentId: string | null | undefined,
  excludeId?: string,
) {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;
  return prisma.inventoryItem.findFirst({
    where: {
      deletedAt: null,
      departmentId: departmentId ?? null,
      // Case-insensitive: "Antenna", "antenna" and "ANTENNA " are the same part
      // to everyone except a string comparison.
      name: { equals: trimmed, mode: 'insensitive' },
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    select: { id: true, name: true, category: true, isShared: true, stock: true, unit: true },
  });
}

/**
 * The archived item a new one would duplicate, if there is one.
 *
 * Archiving an item and later adding "the same part" used to create a second
 * row with none of the first one's history, and the archived row sat there
 * with its name, location and project links unused. Every creation path now
 * asks this first and offers to unarchive (owner, 27 Oct). Same matching rule
 * as findItemNameClash; the newest archive wins when there are several.
 *
 * Rows taken back by "Undo upload" are not archived items: the owner's rule is
 * that an undone upload never happened, so its rows are never offered back and
 * a re-upload creates fresh items with the sheet's numbers.
 */
export async function findArchivedMatch(
  prisma: Pick<PrismaClient, 'inventoryItem'>,
  name: string,
  departmentId: string | null | undefined,
) {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;
  const row = await prisma.inventoryItem.findFirst({
    where: {
      deletedAt: { not: null },
      uploadUndoneAt: null,
      departmentId: departmentId ?? null,
      name: { equals: trimmed, mode: 'insensitive' },
    },
    orderBy: { deletedAt: 'desc' },
    select: { id: true, name: true, stock: true, unit: true, deletedAt: true, department: { select: { name: true } } },
  });
  if (!row) return null;
  return {
    id: row.id, name: row.name, stock: Number(row.stock), unit: row.unit,
    archivedAt: row.deletedAt, departmentName: row.department?.name ?? null,
  };
}

import { PrismaClient } from '@prisma/client';

/**
 * Expands a department assignment down the hierarchy.
 *
 * The Department tree used to be decoration: `parentId` drew the hierarchy on
 * the Departments page, while every scoping query matched a flat list of ids.
 * Nesting "3D printing" under "Hardware" therefore did nothing — the Hardware
 * admin never saw it, and nothing said so. This is what makes nesting mean
 * what it looks like it means.
 *
 * Expansion happens once, in the JWT strategy, so all ~70 existing scoping
 * call sites inherit the behaviour without being touched.
 */

type TreeRow = { id: string; parentId: string | null };

/** id -> direct children, built once per expansion. */
const childIndex = (rows: TreeRow[]): Map<string, string[]> => {
  const idx = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.parentId) continue;
    const list = idx.get(r.parentId);
    if (list) list.push(r.id);
    else idx.set(r.parentId, [r.id]);
  }
  return idx;
};

/**
 * Every descendant of `rootIds`, plus the roots themselves.
 *
 * Iterative with a `seen` set rather than recursive: a cycle in the data
 * (which the re-parent guard prevents, but a bad restore could reintroduce)
 * would otherwise hang the request instead of just returning a set.
 */
export function expandWithDescendants(rootIds: string[], rows: TreeRow[]): string[] {
  const kids = childIndex(rows);
  const seen = new Set<string>();
  const stack = [...rootIds];
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const children = kids.get(id);
    if (children) stack.push(...children);
  }
  return [...seen];
}

/**
 * Every ANCESTOR of `startIds`, plus the starts themselves.
 *
 * The mirror of expandWithDescendants, and the missing half of the model. The
 * tree could only ever be walked downward, so a manager of Hardware saw the
 * stock of its sub-teams while somebody sitting IN a sub-team saw none of
 * Hardware's — the sub-team is part of the department, but the scope said
 * otherwise. That is how an item filed at the parent becomes invisible to the
 * people who work under it, with every screen showing the same word.
 *
 * Same iterative shape and `seen` guard as the descendant walk: a cycle in the
 * data returns a set instead of hanging the request.
 */
export function expandWithAncestors(startIds: string[], rows: TreeRow[]): string[] {
  const parentOf = new Map<string, string | null>();
  for (const r of rows) parentOf.set(r.id, r.parentId);
  const seen = new Set<string>();
  for (const start of startIds) {
    let cursor: string | null | undefined = start;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
  }
  return [...seen];
}

// The org chart changes rarely and this is read on every authenticated
// request, so it is cached briefly. A short TTL rather than explicit
// invalidation: bounded staleness (a new sub-department is picked up within
// seconds) with no cache-busting to forget in the departments service.
const TTL_MS = 10_000;
let cache: { rows: TreeRow[]; at: number } | null = null;

export async function loadDepartmentTree(prisma: PrismaClient): Promise<TreeRow[]> {
  const now = Date.now();
  if (cache && now - cache.at < TTL_MS) return cache.rows;
  const rows = await prisma.department.findMany({ select: { id: true, parentId: true } });
  cache = { rows, at: now };
  return rows;
}

/**
 * Turn a user's raw AdminDepartment rows into the department ids they
 * effectively cover. Rows with `includeSubDepartments` pull in their whole
 * subtree; rows without stay exactly as assigned.
 */
export function effectiveDepartmentIds(
  assignments: { departmentId: string; includeSubDepartments?: boolean }[],
  tree: TreeRow[],
): string[] {
  const inheriting = assignments.filter(a => a.includeSubDepartments !== false).map(a => a.departmentId);
  const pinned = assignments.filter(a => a.includeSubDepartments === false).map(a => a.departmentId);
  return [...new Set([...expandWithDescendants(inheriting, tree), ...pinned])];
}

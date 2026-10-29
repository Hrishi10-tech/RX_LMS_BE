import { expandWithAncestors, expandWithDescendants, loadDepartmentTree } from './department-tree.util';

/**
 * Who a manager covers.
 *
 * Two ways in, and a user only needs one of them:
 *
 *   1. An explicit ManagerUser link — a named reporting line, set on the
 *      user's record. This is how it has always worked and nothing that
 *      relies on it changes.
 *
 *   2. The department tree — the user sits in the manager's own department,
 *      or anywhere nested beneath it.
 *
 * (2) exists because (1) alone left people stranded. Add someone to
 * "3D printing" under "Hardware" without also wiring a reporting line and
 * nobody could approve their requests: the approve path requires a direct
 * report, so it refused every manager, and the request just sat there with
 * no explanation. Departments are the org chart people actually maintain, so
 * they now imply coverage.
 *
 * Deliberately a union, not a replacement: dropping (1) would silently
 * un-manage anyone whose reporting line crosses departments.
 */

type ManagerLike = { id: string; departmentId?: string | null; role?: string };

/**
 * Finance is Associate Finance's manager (26 Oct, owner's rule): an Associate
 * Finance's own requests and indents take Finance's approval as the manager's.
 * Associate Finance carries no department (see role-home-departments), so this
 * is by role, not by the department tree. Finance, Procurement and Inventory
 * themselves have no manager — their manager stage is skipped like anyone
 * nobody covers.
 */
const FINANCE = 'FINANCE';
const ASSOCIATE_FINANCE = 'ASSOCIATE_FINANCE';
const ACTIVE = { isActive: true, deletedAt: null };

/**
 * Department ids a manager covers via the tree — their own department plus
 * everything under it. Empty when the manager has no department.
 */
async function managerDepartmentIds(prisma: any, manager: ManagerLike): Promise<string[]> {
  if (!manager.departmentId) return [];
  const tree = await loadDepartmentTree(prisma);
  return expandWithDescendants([manager.departmentId], tree);
}

/**
 * Prisma `where` fragment selecting the USERS a manager covers. Use it as a
 * `createdBy` / `user` relation filter, or spread it into a User where.
 *
 * Every "my team" list goes through this, so the lists show exactly who the
 * approve path lets the manager act on. Production had team lists built on
 * the explicit links alone: a department full of people with no links showed
 * the manager an empty team and an empty queue, while the approve path —
 * which counts the department — was waiting on that same manager.
 *
 * The manager themselves is never in their own team (their own items live on
 * their personal pages, and nobody approves their own). `membersOnly` drops
 * fellow managers and the department's admins, who are only there because
 * they share the department — My Team lists the people a manager manages, not
 * their peers or the people above them (owner's call, 24 Oct). An explicit
 * link still counts; somebody set it on purpose.
 *
 * Returned without a top-level AND so callers can add their own.
 */
export async function managerScopeUserWhere(
  prisma: any,
  manager: ManagerLike,
  opts: { membersOnly?: boolean } = {},
): Promise<any> {
  if (manager.role === FINANCE) return { id: { not: manager.id }, role: ASSOCIATE_FINANCE };
  const deptIds = await managerDepartmentIds(prisma, manager);
  const clauses: any[] = [{ managers: { some: { managerId: manager.id } } }];
  if (deptIds.length) {
    clauses.push(opts.membersOnly
      ? { departmentId: { in: deptIds }, role: { notIn: ['MANAGER', 'ADMIN'] } }
      : { departmentId: { in: deptIds } });
  }
  return { id: { not: manager.id }, OR: clauses };
}

/**
 * Does this manager cover this user? Used by every approve/act-on
 * authorization check, so they all answer the question identically.
 *
 * `client` is a PrismaClient or a transaction handle — the checks live on
 * both sides.
 */
export async function managerCoversUser(
  client: any,
  manager: ManagerLike,
  userId: string,
): Promise<boolean> {
  if (manager.role === FINANCE) {
    if (userId === manager.id) return false;
    return !!(await client.user.findFirst({ where: { id: userId, role: ASSOCIATE_FINANCE }, select: { id: true } }));
  }
  // Cheap path first: an explicit link is a two-column indexed lookup.
  const link = await client.managerUser.findFirst({
    where: { managerId: manager.id, userId },
    select: { managerId: true },
  });
  if (link) return true;

  const deptIds = await managerDepartmentIds(client, manager);
  if (!deptIds.length) return false;

  const inScope = await client.user.findFirst({
    where: { id: userId, departmentId: { in: deptIds } },
    select: { id: true },
  });
  return !!inScope;
}

/**
 * The manager ids that cover a given user — for "tell their manager" paths.
 * Union of explicit reporting lines and any manager whose department subtree
 * contains the user's department.
 */
export async function managersCoveringUser(client: any, userId: string): Promise<string[]> {
  const [links, user] = await Promise.all([
    // Same "could actually sign" rule as anyManagerCoversUser below.
    client.managerUser.findMany({
      where: { userId, managerId: { not: userId }, manager: { role: 'MANAGER', isActive: true, deletedAt: null } },
      select: { managerId: true },
    }),
    client.user.findUnique({ where: { id: userId }, select: { departmentId: true, role: true } }),
  ]);
  const ids = new Set<string>(links.map((l: any) => l.managerId));

  if (user?.role === ASSOCIATE_FINANCE) {
    const finance = await client.user.findMany({ where: { role: FINANCE, ...ACTIVE, id: { not: userId } }, select: { id: true } });
    for (const f of finance) ids.add(f.id);
  }

  if (user?.departmentId) {
    const tree = await loadDepartmentTree(client);
    // Every manager whose own department is an ANCESTOR of the user's — i.e.
    // whose subtree contains it. Walked from the manager side because the set
    // of managers is small and the ancestor chain is short.
    const managers = await client.user.findMany({
      where: { role: 'MANAGER', isActive: true, deletedAt: null, departmentId: { not: null } },
      select: { id: true, departmentId: true },
    });
    for (const m of managers) {
      if (m.id === userId) continue;
      if (expandWithDescendants([m.departmentId as string], tree).includes(user.departmentId)) {
        ids.add(m.id);
      }
    }
  }
  return [...ids];
}

/**
 * Does ANYBODY manage this user?
 *
 * The exact inverse of `managerCoversUser`, asked without naming a manager,
 * and it must answer by the same two rules or the two disagree: an explicit
 * reporting line, OR a MANAGER sitting at or above the user's department.
 *
 * This exists because of a production stall. An indent in a department
 * configured to need the manager's signature first sat forever waiting on a
 * manager who did not exist — nobody could sign, and nothing in the UI said
 * why. The approval gate now asks this question, and when the answer is no it
 * records the manager stage as skipped and lets the admin's signature stand
 * alone. A department can be strict about its chain of command without being
 * able to deadlock on a link in it that was never filled.
 *
 * Note the direction of the tree walk. `managerCoversUser` goes DOWN from the
 * manager (a manager covers their department and everything nested under it),
 * so asked from the user's end the same relation goes UP: the user's own
 * department plus every ancestor is where a covering manager could sit.
 */
export async function anyManagerCoversUser(client: any, userId: string): Promise<boolean> {
  // Only a manager who could actually sign: active, still a MANAGER, and not
  // the requester themselves (nobody approves their own indent). A reporting
  // line to someone deactivated or demoted, or a department whose only manager
  // raised the indent, used to count as "covered" — so a MANAGER_REQUIRED
  // department waited forever on a signature nobody was allowed to give.
  const link = await client.managerUser.findFirst({
    where: {
      userId,
      managerId: { not: userId },
      manager: { role: 'MANAGER', isActive: true, deletedAt: null },
    },
    select: { managerId: true },
  });
  if (link) return true;

  const user = await client.user.findUnique({
    where: { id: userId },
    select: { departmentId: true, role: true },
  });
  if (user?.role === ASSOCIATE_FINANCE) {
    return !!(await client.user.findFirst({ where: { role: FINANCE, ...ACTIVE, id: { not: userId } }, select: { id: true } }));
  }
  if (!user?.departmentId) return false;

  const tree = await loadDepartmentTree(client);
  const coveringDeptIds = expandWithAncestors([user.departmentId], tree);
  const manager = await client.user.findFirst({
    where: {
      id: { not: userId },
      role: 'MANAGER',
      isActive: true,
      deletedAt: null,
      departmentId: { in: coveringDeptIds },
    },
    select: { id: true },
  });
  return !!manager;
}

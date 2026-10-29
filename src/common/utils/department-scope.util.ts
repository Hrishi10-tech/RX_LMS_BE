import { UserRole } from '@prisma/client';

/**
 * Represents the minimal user shape needed for department scoping.
 */
export interface ScopedUser {
  role: UserRole | string;
  departmentId?: string | null;
  adminDepartments?: Array<{ departmentId: string }>;
  /**
   * Departments this user's OWN department scope expands to — their
   * department plus everything nested under it. Populated by the JWT
   * strategy for MANAGER only, because oversight is a manager's job; a
   * plain user stays pinned to their own department.
   *
   * Present so this function can stay synchronous and DB-free: the tree
   * walk happens once per request at the edge, not on every call here.
   */
  scopedDepartmentIds?: string[];

  /**
   * This user's department plus every department ABOVE it. Populated by the
   * JWT strategy for anyone who has a department, and read only when a caller
   * passes `includeAncestors` — see the option below.
   */
  departmentAncestorIds?: string[];
}

/**
 * Options to customise how department scoping behaves.
 */
export interface DepartmentScopeOptions {
  /**
   * Extra roles (beyond SUPER_ADMIN) that should see all departments.
   * Example: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB]
   */
  globalRoles?: string[];

  /**
   * When true, non-global/non-admin users will also see items with
   * `departmentId: null` (unassigned items) via an OR clause.
   * Defaults to false.
   */
  includeUnassigned?: boolean;

  /**
   * Treat the user's department as including its ANCESTORS.
   *
   * For stock visibility only. A sub-team is part of its parent department and
   * draws on the parent's shelves, so a user in "3D PRINTING" must see
   * Hardware's stock. Without this they saw none of it while every screen said
   * "Hardware" — the shape of the invisible-item reports.
   *
   * Deliberately opt-in rather than the default: paperwork scoping (indents,
   * requests, BOMs) should NOT widen this way. Drawing on the parent's stores
   * is not the same as reading the parent's requests.
   *
   * A no-op for a top-level department, where the chain is just [self].
   */
  includeAncestors?: boolean;
}

/**
 * Builds a Prisma-compatible `departmentId` filter based on the user's role
 * and department memberships.
 *
 * - SUPER_ADMIN (and any role in `globalRoles`) => no filter (sees everything)
 * - ADMIN => `{ departmentId: { in: [...adminDepartments] } }`
 * - Others => `{ departmentId: user.departmentId }`
 *
 * When `includeUnassigned` is true, ADMIN and "other" users get an OR clause
 * that also matches `departmentId: null`.
 *
 * Returns a partial Prisma `where` object that can be spread into a query.
 *
 * @example
 * ```ts
 * const where: any = { ...buildDepartmentScope(user, { globalRoles: ['PROCUREMENT'] }) };
 * if (filters.status) where.status = filters.status;
 * ```
 */
export function buildDepartmentScope(
  user: ScopedUser,
  options: DepartmentScopeOptions = {},
): Record<string, any> {
  const { globalRoles = [], includeUnassigned = false, includeAncestors = false } = options;

  // SUPER_ADMIN always sees everything
  if (user.role === UserRole.SUPER_ADMIN) return {};

  // LAB users can serve multiple departments. If they have been assigned to
  // specific departments via adminDepartments, scope to those — otherwise fall
  // through to the globalRoles check (preserves the legacy "lab sees all" mode
  // for labs that aren't tied to specific departments yet).
  if (user.role === UserRole.LAB) {
    const labDepts = (user.adminDepartments ?? []).map((ad) => ad.departmentId);
    if (labDepts.length > 0) {
      if (includeUnassigned) {
        return { OR: [{ departmentId: { in: labDepts } }, { departmentId: null }] };
      }
      return { departmentId: { in: labDepts } };
    }
    // No specific assignments → behave like the legacy global lab below.
  }

  // Extra global roles see everything too
  if (globalRoles.includes(user.role as string)) return {};

  // ADMIN — scoped to their administered departments
  if (user.role === UserRole.ADMIN) {
    const allowedDepts = (user.adminDepartments ?? []).map((ad) => ad.departmentId);
    if (includeUnassigned) {
      return {
        OR: [
          { departmentId: { in: allowedDepts } },
          { departmentId: null },
        ],
      };
    }
    return { departmentId: { in: allowedDepts } };
  }

  // A manager's own department scope covers the departments nested under it
  // (see ScopedUser.scopedDepartmentIds). Without this, a request raised in a
  // sub-department was filtered out of the manager's queue before the
  // team-scope filter was even applied — so it never appeared, even though
  // the approve path would have accepted it.
  if (user.scopedDepartmentIds?.length) {
    if (includeUnassigned) {
      return {
        OR: [
          { departmentId: { in: user.scopedDepartmentIds } },
          { departmentId: null },
        ],
      };
    }
    return { departmentId: { in: user.scopedDepartmentIds } };
  }

  // All other roles — scoped to own department, and (for stock only) the
  // departments above it.
  if (user.departmentId) {
    // A sub-team draws on its parent department's shelves. Without this, an
    // item filed at "Hardware" was invisible to everyone sitting in
    // "3D PRINTING" underneath it — the exact shape of the invisible-item
    // reports, and undiagnosable on screen because both read "Hardware".
    // For a top-level department the chain is just [self], so this changes
    // nothing for the majority.
    const ids =
      includeAncestors && user.departmentAncestorIds?.length
        ? user.departmentAncestorIds
        : [user.departmentId];
    const match = ids.length > 1 ? { departmentId: { in: ids } } : { departmentId: ids[0] };

    if (includeUnassigned) {
      return {
        OR: [
          match,
          { departmentId: null },
        ],
      };
    }
    return match;
  }

  // A user with NO department.
  //
  // This used to `return {}` for everyone — an empty where, which Prisma reads
  // as NO FILTER. So the one shape with no claim to any department got the
  // widest possible answer. A plain USER created without a department was
  // shown every indent in the organisation — 34 of them here, from teams they
  // have nothing to do with — and every one 404'd when clicked, because the
  // detail endpoint applied a stricter rule than the list that produced it.
  // The 404s were the honest half.
  //
  // But "no department" means two different things depending on who is asking.
  // PROCUREMENT, FINANCE, INVENTORY, LAB and ASSOCIATE_FINANCE are org-wide
  // FUNCTIONS — having no department is correct for them, and roughly fifteen
  // call sites were written against the unfiltered answer they got. What each
  // of those roles may see is decided per call site by `globalRoles`, and
  // re-scoping all of them from here would be a silent, sweeping permission
  // change dressed up as a bug fix. They keep the behaviour they had.
  //
  // For a USER or MANAGER, no department is a GAP IN THE RECORD, not a
  // statement about their remit — and it must not read as "everything".
  // `{ in: [] }` matches nothing, which is what belonging to no department
  // should mean. The inventory list is unaffected either way: it passes
  // includeUnassigned, so it takes the branch above and still shows shared and
  // unassigned stock to everyone.
  if (includeUnassigned) return { departmentId: null };
  const DEPARTMENTLESS_BY_DESIGN: string[] = [
    UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY,
    UserRole.LAB, UserRole.ASSOCIATE_FINANCE,
  ];
  if (DEPARTMENTLESS_BY_DESIGN.includes(user.role as string)) return {};
  return { departmentId: { in: [] } };
}

/**
 * Returns the list of department IDs an ADMIN user controls, or `null` for
 * roles that don't use admin-department scoping.  Useful for single-item
 * permission checks (create / update guards).
 */
export function getAdminDepartmentIds(user: ScopedUser): string[] | null {
  if (user.role !== UserRole.ADMIN) return null;
  return (user.adminDepartments ?? []).map((ad) => ad.departmentId);
}

/**
 * Applies a caller-supplied `?departmentId=` filter to a `where` that has
 * ALREADY been seeded with `buildDepartmentScope`, narrowing it instead of
 * replacing it.
 *
 * Why this exists: every list endpoint used to do
 *
 *   const where = { ...buildDepartmentScope(user) };   // departmentId = own scope
 *   if (filters.departmentId) where.departmentId = filters.departmentId;  // clobbered
 *
 * The second line overwrote the scope the first line had just established, so
 * `?departmentId=<any id>` REPLACED the caller's scope rather than filtering
 * inside it. Verified live before this fix: a plain USER in Hardware, and an
 * ADMIN scoped to Hardware + Documentation, both returned Software's rows by
 * passing `?departmentId=<software>` — while the same request without the
 * parameter correctly returned only their own department's.
 *
 * A department the caller cannot see resolves to `{ in: [] }` — an empty
 * result, not a 403. This keeps the parameter behaving like a filter, and does
 * not reveal whether the requested department exists.
 *
 * Mutates `where` in place, mirroring how the call sites already build it.
 */
export function narrowDepartmentFilter(
  where: Record<string, any>,
  requestedDepartmentId?: string,
): void {
  if (!requestedDepartmentId) return;

  const scope = where.departmentId;

  // No `departmentId` constraint from the scope. Either the caller is
  // unscoped (SUPER_ADMIN / a global role, where buildDepartmentScope returns
  // `{}`), or the scope is expressed as a top-level `OR` (the
  // includeUnassigned shape). Assigning is correct for both: Prisma ANDs
  // top-level keys, so an OR-shaped scope still constrains the result.
  if (scope === undefined || scope === null) {
    where.departmentId = requestedDepartmentId;
    return;
  }

  // Scoped to exactly one department.
  if (typeof scope === 'string') {
    where.departmentId = scope === requestedDepartmentId ? requestedDepartmentId : { in: [] };
    return;
  }

  // Scoped to a set (ADMIN's adminDepartments, a MANAGER's department subtree,
  // a LAB's assigned departments).
  if (Array.isArray(scope?.in)) {
    where.departmentId = scope.in.includes(requestedDepartmentId)
      ? requestedDepartmentId
      : { in: [] };
    return;
  }

  // Some other Prisma filter shape we don't recognise. Don't guess and don't
  // drop either constraint — AND them together so the scope always still applies.
  where.AND = [...(where.AND ?? []), { departmentId: requestedDepartmentId }];
}

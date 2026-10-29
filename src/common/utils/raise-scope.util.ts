/**
 * May this person raise (or move) a request or indent under this department?
 *
 *   - USER / MANAGER: only their own department; LAB: also the departments it serves.
 *   - ADMIN: one of the departments they administer.
 *   - Everyone else (Super Admin, Procurement, Finance, Inventory, Associate
 *     Finance): any — central roles that span every department.
 *
 * The indent create path already enforced this; component requests took the
 * department straight from the browser, so a user could file a request under
 * another department and have THAT department's admins approve it.
 *
 * Returns the reason it is refused, or null when allowed.
 */
export function raiseScopeProblem(
  user: { role: string; departmentId?: string | null; adminDepartments?: Array<{ departmentId: string }> | null },
  departmentId: string | null | undefined,
  what = 'requests',
): string | null {
  if (!departmentId) return `Pick a department for this ${what === 'requests' ? 'request' : 'indent'}.`;
  if (['USER', 'MANAGER', 'LAB'].includes(user.role)) {
    // A lab serves several departments (kept on adminDepartments, like an admin's).
    const served = user.role === 'LAB' ? (user.adminDepartments ?? []).map((d) => d.departmentId) : [];
    return user.departmentId === departmentId || served.includes(departmentId)
      ? null
      : `You can only raise ${what} under your own department.`;
  }
  if (user.role === 'ADMIN') {
    const mine = (user.adminDepartments ?? []).map((d) => d.departmentId);
    return mine.includes(departmentId) ? null : `You can only raise ${what} under departments you administer.`;
  }
  return null;
}

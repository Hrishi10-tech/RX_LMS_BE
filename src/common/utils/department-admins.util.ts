import { expandWithAncestors, loadDepartmentTree } from './department-tree.util';

/**
 * The admins responsible for a department: active ADMINs of it, or of a
 * department above it whose rights cover the ones beneath. Used wherever
 * "tell / ask that department's admin" — a password set by someone else, a
 * deactivated person's work to take over.
 */
export async function departmentAdminIds(client: any, departmentId: string): Promise<string[]> {
  const above = expandWithAncestors([departmentId], await loadDepartmentTree(client)).filter((d) => d !== departmentId);
  const rows = await client.adminDepartment.findMany({
    where: {
      user: { role: 'ADMIN', isActive: true, deletedAt: null },
      OR: [{ departmentId }, { departmentId: { in: above }, includeSubDepartments: true }],
    },
    select: { userId: true },
  });
  return [...new Set<string>(rows.map((r: { userId: string }) => r.userId))];
}

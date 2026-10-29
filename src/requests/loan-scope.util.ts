import { ForbiddenException } from '@nestjs/common';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { managerCoversUser } from '../common/utils/manager-scope.util';

/**
 * Admins and managers start returns and extensions on someone else's behalf —
 * but only within their reach: an Admin for the departments they run, a Manager
 * for the people they cover. Unscoped, any of them could extend or recall any
 * loan in the organisation. Their own loans (raised or responsible for) are
 * always theirs to act on.
 */
export async function assertMayActOnLoan(
  client: any,
  user: any,
  loan: { createdById: string; departmentId: string; responsiblePersons?: Array<{ userId: string }> },
  action: string,
): Promise<void> {
  const own = loan.createdById === user.id || (loan.responsiblePersons ?? []).some((rp) => rp.userId === user.id);
  if (own) return;
  if (user.role === 'ADMIN') {
    if ((getAdminDepartmentIds(user) ?? []).includes(loan.departmentId)) return;
    throw new ForbiddenException(`You can only ${action} for loans in departments you administer.`);
  }
  if (user.role === 'MANAGER') {
    if (await managerCoversUser(client, user, loan.createdById)) return;
    throw new ForbiddenException(`You can only ${action} for people you manage.`);
  }
}

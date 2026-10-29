import { UserRole } from '@prisma/client';

/**
 * What a Super Admin's one-step role change has to clean up.
 *
 * Promote / demote move one rung at a time because each rung has its own
 * cleanup (reporting lines, administered departments, the payment queue). A
 * direct jump — User straight to Finance — has to do every rung's cleanup at
 * once, decided from where the person starts and where they land rather than
 * from the path between. Kept pure so the whole matrix is unit-tested.
 */

/** Roles that work across every department and so have none of their own. */
export const ORG_WIDE_ROLES: UserRole[] = [
  UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE,
];
/** Roles that hold a SET of departments (administered / served) in AdminDepartment. */
export const MULTI_DEPT_ROLES: UserRole[] = [UserRole.ADMIN, UserRole.LAB];
/** Roles that report to a manager. */
export const REPORTING_ROLES: UserRole[] = [UserRole.USER, UserRole.LAB];
/** Roles that can have people reporting to them. */
const TEAM_ROLES: UserRole[] = [UserRole.MANAGER, UserRole.ADMIN];
const PAYMENT_ROLES: UserRole[] = [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE];

export type RoleChangePlan = {
  /** Org-wide role: no home department. */
  clearDepartment: boolean;
  /** USER / MANAGER: exactly one department, required. */
  needsDepartment: boolean;
  /** ADMIN / LAB: a set of departments, at least one. */
  multiDept: boolean;
  /** Leaving ADMIN / LAB for a role that has no department set. */
  clearAdminDepartments: boolean;
  /** No longer a role that reports to a manager. */
  dropReportingLine: boolean;
  /** Leaving a role people report to: their reports are re-pointed or left unassigned. */
  handOverReports: boolean;
  /** Leaving the payment roles: payments assigned to them go back to the pool. */
  releasePayments: boolean;
  /** Leaving FINANCE: refused if they are the last active Finance user. */
  checkLastFinance: boolean;
};

export function planRoleChange(from: UserRole, to: UserRole): RoleChangePlan {
  return {
    clearDepartment: ORG_WIDE_ROLES.includes(to),
    needsDepartment: to === UserRole.USER || to === UserRole.MANAGER,
    multiDept: MULTI_DEPT_ROLES.includes(to),
    clearAdminDepartments: MULTI_DEPT_ROLES.includes(from) && !MULTI_DEPT_ROLES.includes(to),
    dropReportingLine: !REPORTING_ROLES.includes(to),
    // MANAGER → ADMIN keeps the team, exactly as promote does.
    handOverReports: TEAM_ROLES.includes(from) && !TEAM_ROLES.includes(to),
    releasePayments: PAYMENT_ROLES.includes(from) && !PAYMENT_ROLES.includes(to),
    checkLastFinance: from === UserRole.FINANCE && to !== UserRole.FINANCE,
  };
}

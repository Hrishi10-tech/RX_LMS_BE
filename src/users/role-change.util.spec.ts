import { UserRole } from '@prisma/client';
import { planRoleChange } from './role-change.util';

describe('planRoleChange', () => {
  it('User straight to Finance: no department, no manager, nothing to hand over', () => {
    expect(planRoleChange(UserRole.USER, UserRole.FINANCE)).toEqual({
      clearDepartment: true, needsDepartment: false, multiDept: false, clearAdminDepartments: false,
      dropReportingLine: true, handOverReports: false, releasePayments: false, checkLastFinance: false,
    });
  });

  it('Manager to User hands over the team and keeps a department', () => {
    const p = planRoleChange(UserRole.MANAGER, UserRole.USER);
    expect(p.handOverReports).toBe(true);
    expect(p.needsDepartment).toBe(true);
    expect(p.dropReportingLine).toBe(false);
  });

  it('Manager to Admin keeps the team (same as promote)', () => {
    const p = planRoleChange(UserRole.MANAGER, UserRole.ADMIN);
    expect(p.handOverReports).toBe(false);
    expect(p.multiDept).toBe(true);
    expect(p.dropReportingLine).toBe(true);
  });

  it('Admin to Inventory drops the administered departments and the team', () => {
    const p = planRoleChange(UserRole.ADMIN, UserRole.INVENTORY);
    expect(p.clearAdminDepartments).toBe(true);
    expect(p.clearDepartment).toBe(true);
    expect(p.handOverReports).toBe(true);
  });

  it('Finance leaving the payment roles is checked for last-Finance and releases payments', () => {
    const p = planRoleChange(UserRole.FINANCE, UserRole.USER);
    expect(p.checkLastFinance).toBe(true);
    expect(p.releasePayments).toBe(true);
  });

  it('Finance to Associate Finance keeps the payments but is still checked for last-Finance', () => {
    const p = planRoleChange(UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE);
    expect(p.checkLastFinance).toBe(true);
    expect(p.releasePayments).toBe(false);
  });

  it('Associate Finance to Procurement releases the payments assigned to them', () => {
    expect(planRoleChange(UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT).releasePayments).toBe(true);
  });

  it('a Lab login keeps its reporting line; Lab to Admin keeps the department set', () => {
    expect(planRoleChange(UserRole.USER, UserRole.LAB).dropReportingLine).toBe(false);
    expect(planRoleChange(UserRole.LAB, UserRole.ADMIN).clearAdminDepartments).toBe(false);
  });
});

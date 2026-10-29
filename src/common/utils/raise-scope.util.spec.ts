import { raiseScopeProblem } from './raise-scope.util';

describe('raiseScopeProblem', () => {
  it('keeps users, managers and labs to their own department', () => {
    expect(raiseScopeProblem({ role: 'USER', departmentId: 'hw' }, 'hw')).toBeNull();
    expect(raiseScopeProblem({ role: 'USER', departmentId: 'hw' }, 'sw')).toMatch(/own department/);
    expect(raiseScopeProblem({ role: 'MANAGER', departmentId: 'hw' }, 'sw')).toMatch(/own department/);
  });
  it('keeps admins to the departments they run', () => {
    const admin = { role: 'ADMIN', departmentId: 'hw', adminDepartments: [{ departmentId: 'hw' }, { departmentId: 'mech' }] };
    expect(raiseScopeProblem(admin, 'mech')).toBeNull();
    expect(raiseScopeProblem(admin, 'sw')).toMatch(/administer/);
  });
  it('lets central roles raise anywhere, and always needs a department', () => {
    expect(raiseScopeProblem({ role: 'INVENTORY' }, 'sw')).toBeNull();
    expect(raiseScopeProblem({ role: 'SUPER_ADMIN' }, null)).toMatch(/Pick a department/);
  });
});

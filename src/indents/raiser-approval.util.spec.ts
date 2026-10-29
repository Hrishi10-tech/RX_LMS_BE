import {
  loadRaiserApproval,
  raiserApprovalStamp,
  raiserApprovesOwnIndent,
  reapplyRaiserApproval,
} from './raiser-approval.util';

/**
 * Who signs their own indent, and what a re-sign is allowed to touch.
 */
describe('raiserApprovesOwnIndent', () => {
  const dept = 'dept-hw';

  it('an admin of the department signs tech, not CEO', () => {
    expect(raiserApprovesOwnIndent({ role: 'ADMIN', adminDepartments: [{ departmentId: dept }] }, dept))
      .toEqual({ tech: true, ceo: false });
  });

  it('an admin raising for a department they do not run goes through the chain', () => {
    expect(raiserApprovesOwnIndent({ role: 'ADMIN', adminDepartments: [{ departmentId: 'other' }] }, dept))
      .toEqual({ tech: false, ceo: false });
  });

  it('a super admin signs both', () => {
    expect(raiserApprovesOwnIndent({ role: 'SUPER_ADMIN', adminDepartments: [] }, dept))
      .toEqual({ tech: true, ceo: true });
  });

  it.each(['USER', 'MANAGER', 'LAB', 'PROCUREMENT', 'FINANCE'])('%s signs nothing', (role) => {
    // LAB rows live in AdminDepartment too — a department link alone is not enough.
    expect(raiserApprovesOwnIndent({ role, adminDepartments: [{ departmentId: dept }] }, dept))
      .toEqual({ tech: false, ceo: false });
  });

  it('a missing user signs nothing', () => {
    expect(raiserApprovesOwnIndent(null, dept)).toEqual({ tech: false, ceo: false });
  });
});

describe('loadRaiserApproval', () => {
  it('a deactivated admin signs nothing', async () => {
    const client = { user: { findUnique: async () => ({ role: 'ADMIN', isActive: false, adminDepartments: [{ departmentId: 'd' }] }) } };
    expect(await loadRaiserApproval(client, 'u', 'd')).toEqual({ tech: false, ceo: false });
  });
});

describe('raiserApprovalStamp', () => {
  it('stamps only the signatures given, at the amount given', () => {
    const now = new Date('2026-10-22T10:00:00Z');
    expect(raiserApprovalStamp({ tech: true, ceo: false }, 'u1', 1500, now)).toEqual({
      techApprovalStatus: 'APPROVED', techApprovedById: 'u1', techApprovedAt: now,
      techApprovedAtAmount: 1500, techRejectionReason: null,
    });
    expect(raiserApprovalStamp({ tech: false, ceo: false }, 'u1', 1500, now)).toEqual({});
  });
});

describe('reapplyRaiserApproval', () => {
  const fakeClient = (indent: any, raiser: any) => {
    const writes: any[] = [];
    const history: any[] = [];
    return {
      writes,
      history,
      indent: {
        findUnique: async () => indent,
        update: async (args: any) => { writes.push(args.data); },
      },
      user: { findUnique: async () => raiser },
      approvalHistory: { create: async (args: any) => { history.push(args.data); } },
    };
  };
  const base = {
    createdById: 'admin1', departmentId: 'd', grandTotal: 25000,
    techApprovalStatus: 'PENDING', ceoApprovalStatus: 'PENDING',
    managerApprovalStatus: 'PENDING', managerApprovalSkipped: false,
  };
  const admin = { role: 'ADMIN', isActive: true, adminDepartments: [{ departmentId: 'd' }] };

  it("re-signs an admin's reset indent, passes the manager stage, leaves CEO waiting", async () => {
    const c = fakeClient(base, admin);
    expect(await reapplyRaiserApproval(c, 'i1')).toEqual({ tech: true, ceo: false });
    expect(c.writes[0]).toMatchObject({ techApprovalStatus: 'APPROVED', techApprovedAtAmount: 25000, managerApprovalSkipped: true });
    expect(c.writes[0].ceoApprovalStatus).toBeUndefined();
    expect(c.history[0]).toMatchObject({ action: 'AUTO_APPROVED', performedById: null });
  });

  it('never overturns a rejection', async () => {
    const c = fakeClient({ ...base, techApprovalStatus: 'REJECTED' }, admin);
    expect(await reapplyRaiserApproval(c, 'i1')).toEqual({ tech: false, ceo: false });
    expect(c.writes).toHaveLength(0);
    expect(c.history).toHaveLength(0);
  });

  it("does nothing for a plain user's indent", async () => {
    const c = fakeClient(base, { role: 'USER', isActive: true, adminDepartments: [] });
    expect(await reapplyRaiserApproval(c, 'i1')).toEqual({ tech: false, ceo: false });
    expect(c.writes).toHaveLength(0);
  });
});

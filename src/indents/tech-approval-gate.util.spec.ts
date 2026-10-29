import { resolveTechApprovalGate, GateIndent } from './tech-approval-gate.util';

/**
 * The one decision both the admin's Approve button and the tech-approve
 * endpoint use. The button used to stay live in a department that REQUIRES
 * the manager to sign first, and the click came back as a red error; it is
 * now disabled from this same function, so the two cannot disagree.
 *
 * A fake client stands in for Prisma, answering only the lookups
 * anyManagerCoversUser makes: an explicit reporting line, or a manager in the
 * requester's department.
 */
const client = (opts: { hasManager: boolean }) => {
  const calls = { managerLookups: 0 };
  return {
    calls,
    managerUser: {
      findFirst: async () => { calls.managerLookups++; return opts.hasManager ? { managerId: 'm1' } : null; },
    },
    user: {
      findUnique: async () => ({ departmentId: null }),
      findFirst: async () => null,
    },
    department: { findMany: async () => [] },
  };
};

const indent = (over: Partial<GateIndent> = {}): GateIndent => ({
  createdById: 'u1',
  managerApprovalStatus: 'PENDING',
  techApprovalStatus: 'PENDING',
  managerApprovalSkipped: false,
  managerApprovalBypassedById: null,
  department: { indentApprovalMode: 'MANAGER_REQUIRED' },
  ...over,
});

describe('resolveTechApprovalGate', () => {
  it('blocks the admin in a REQUIRED department until the manager signs', async () => {
    const g = await resolveTechApprovalGate(client({ hasManager: true }), indent());
    expect(g.kind).toBe('block');
    expect((g as any).message).toContain('requires the manager to approve first');
  });

  it('lets the admin through once the manager has signed', async () => {
    const g = await resolveTechApprovalGate(client({ hasManager: true }), indent({ managerApprovalStatus: 'APPROVED' }));
    expect(g.kind).toBe('ok');
  });

  it('never strands an indent whose requester has no manager at all', async () => {
    // REQUIRED, manager stage still PENDING — but there is nobody who could
    // sign it. Blocking here would leave the indent stuck for ever.
    const g = await resolveTechApprovalGate(client({ hasManager: false }), indent());
    expect(g.kind).toBe('ok');
  });

  it('only warns, never blocks, in an OPTIONAL department', async () => {
    const g = await resolveTechApprovalGate(
      client({ hasManager: true }),
      indent({ department: { indentApprovalMode: 'MANAGER_OPTIONAL' } }),
    );
    expect(g.kind).toBe('confirm');
  });

  it('blocks after a manager rejection whatever the department setting', async () => {
    const g = await resolveTechApprovalGate(
      client({ hasManager: true }),
      indent({ managerApprovalStatus: 'REJECTED', department: { indentApprovalMode: 'MANAGER_OPTIONAL' } }),
    );
    expect(g.kind).toBe('block');
  });

  it('looks each requester up once across a whole page of indents', async () => {
    const c = client({ hasManager: true });
    const covers = new Map<string, Promise<boolean>>();
    await Promise.all([1, 2, 3, 4, 5].map(() => resolveTechApprovalGate(c, indent(), covers)));
    expect(c.calls.managerLookups).toBe(1);
  });

  it('does not look anyone up when the manager has already signed', async () => {
    const c = client({ hasManager: true });
    await resolveTechApprovalGate(c, indent({ managerApprovalStatus: 'APPROVED' }));
    expect(c.calls.managerLookups).toBe(0);
  });
});

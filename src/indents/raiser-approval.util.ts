/**
 * An indent raised by somebody who would have to approve it anyway is
 * approved the moment it is raised.
 *
 *   - A department ADMIN raising in a department they administer: the tech
 *     signature is theirs to give, and the four-eyes rule forbade them giving
 *     it, so the indent sat waiting on an admin that a one-admin department
 *     does not have. Tech is stamped; the manager stage is passed over with
 *     it. The CEO signature is NOT — an admin's ₹20k+ indent still waits for
 *     the Super Admin whenever the CEO lane is on.
 *   - A SUPER_ADMIN: they are the CEO step and outrank the department one.
 *     Both are stamped.
 *
 * Everybody else (users, managers, an admin raising for a department they do
 * not run) goes through the normal chain.
 *
 * Pure decision + a stamp builder, kept out of the services so it can be
 * unit-tested without the NestJS graph (see indent-approval-mode.ts).
 */

export interface RaiserApproval {
  tech: boolean;
  ceo: boolean;
}

export const NO_RAISER_APPROVAL: RaiserApproval = { tech: false, ceo: false };

export function raiserApprovesOwnIndent(
  raiser: { role: string; adminDepartments?: { departmentId: string }[] } | null | undefined,
  departmentId: string,
): RaiserApproval {
  if (!raiser) return NO_RAISER_APPROVAL;
  if (raiser.role === 'SUPER_ADMIN') return { tech: true, ceo: true };
  if (raiser.role === 'ADMIN' && (raiser.adminDepartments ?? []).some((d) => d.departmentId === departmentId)) {
    return { tech: true, ceo: false };
  }
  return NO_RAISER_APPROVAL;
}

/** Look the raiser up and decide. `client` is a Prisma client or transaction. */
export async function loadRaiserApproval(client: any, raiserId: string, departmentId: string): Promise<RaiserApproval> {
  const raiser = await client.user.findUnique({
    where: { id: raiserId },
    select: { role: true, isActive: true, adminDepartments: { select: { departmentId: true } } },
  });
  // A deactivated account approves nothing, including its own old indents.
  if (!raiser || raiser.isActive === false) return NO_RAISER_APPROVAL;
  return raiserApprovesOwnIndent(raiser, departmentId);
}

/**
 * The column values for the signatures the raiser gives, at `amount`. The
 * amount is what the PO-sourcing gate later compares against, exactly as if
 * the raiser had clicked Approve at that price.
 */
export function raiserApprovalStamp(r: RaiserApproval, raiserId: string, amount: unknown, now = new Date()) {
  return {
    ...(r.tech ? {
      techApprovalStatus: 'APPROVED',
      techApprovedById: raiserId,
      techApprovedAt: now,
      techApprovedAtAmount: amount,
      techRejectionReason: null,
    } : {}),
    ...(r.ceo ? {
      ceoApprovalStatus: 'APPROVED',
      ceoApprovedById: raiserId,
      ceoApprovedAt: now,
      ceoApprovedAtAmount: amount,
    } : {}),
  };
}

export const RAISER_APPROVAL_NOTE = 'Raised by an approver — approved automatically.';

/**
 * Re-stamp an indent whose signatures were just reset to PENDING (re-pricing,
 * an edited slip, a rejected quote). Without this an admin's own indent would
 * fall back into a queue nobody can clear — the exact deadlock auto-approval
 * exists to remove. Only fills signatures that are PENDING; a REJECTED one is
 * a decision and is left alone. Returns what it stamped.
 *
 * Does not move the indent's status — callers that put it back to PENDING
 * run the normal transition afterwards.
 */
export async function reapplyRaiserApproval(client: any, indentId: string): Promise<RaiserApproval> {
  const indent = await client.indent.findUnique({
    where: { id: indentId },
    select: {
      createdById: true, departmentId: true, grandTotal: true,
      techApprovalStatus: true, ceoApprovalStatus: true,
      managerApprovalStatus: true, managerApprovalSkipped: true,
    },
  });
  if (!indent) return NO_RAISER_APPROVAL;
  const r = await loadRaiserApproval(client, indent.createdById, indent.departmentId);
  const applied: RaiserApproval = {
    tech: r.tech && indent.techApprovalStatus === 'PENDING',
    ceo: r.ceo && indent.ceoApprovalStatus === 'PENDING',
  };
  if (!applied.tech && !applied.ceo) return NO_RAISER_APPROVAL;
  await client.indent.update({
    where: { id: indentId },
    data: {
      ...raiserApprovalStamp(applied, indent.createdById, indent.grandTotal),
      // The manager stage exists to vet the requester's ask; when the requester
      // is the approver there is nothing for it to add.
      ...(applied.tech && indent.managerApprovalStatus === 'PENDING' && !indent.managerApprovalSkipped
        ? { managerApprovalSkipped: true }
        : {}),
    },
  });
  await client.approvalHistory.create({
    data: {
      entityType: 'INDENT',
      entityId: indentId,
      action: 'AUTO_APPROVED',
      performedById: null,
      notes: RAISER_APPROVAL_NOTE,
    },
  });
  return applied;
}

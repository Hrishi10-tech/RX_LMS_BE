import { resolveTechApprovalGate } from './tech-approval-gate.util';
import { reapplyRaiserApproval } from './raiser-approval.util';
import { Injectable, BadRequestException, ConflictException, ForbiddenException, NotFoundException, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient, IndentStatus, UserRole, ApprovalStatus, BomLineReviewStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { ceoApprovalRequiredFor, isCeoApprovalRequired } from '../common/config/thresholds';
import { ApprovalHistoryService } from '../approval-history';
import { NotificationsService } from '../notifications/notifications.service';
import { SAFE_USER_SELECT } from '../common/utils/safe-user-select.util';
import { fmtMoney, fmtMoneyOrTbd } from '../common/utils/money.util';
import { IndentItemsService } from './indent-items.service';
import { BomFulfillmentService } from '../bom-lists/bom-fulfillment.service';
import { ReviewIndentLinesDto } from './dto';
import {
  ApprovalStages,
  departmentApprovalComplete,
} from './indent-approval-mode';
import { anyManagerCoversUser, managerCoversUser, managersCoveringUser } from '../common/utils/manager-scope.util';
import { expandWithAncestors, loadDepartmentTree } from '../common/utils/department-tree.util';
import { buildDepartmentScope } from '../common/utils/department-scope.util';
import { departmentAdminIds } from '../common/utils/department-admins.util';

// Stable bigint per indent id so concurrent approvals (tech + ceo, or two admins
// of the same dept) serialise on the same Postgres advisory lock. This is what
// stops a tech-revoke + ceo-approve from interleaving and pushing the indent
// past PENDING with a missing approval.
function indentLockKey(indentId: string): number {
  let h = 0;
  for (let i = 0; i < indentId.length; i++) {
    h = ((h * 31) + indentId.charCodeAt(i)) | 0;
  }
  // Keep within signed int32 range; Postgres advisory locks accept int4/int8.
  return Math.abs(h) % 2147483647;
}

@Injectable()
export class IndentApprovalService implements OnModuleInit {
  private readonly logger = new Logger(IndentApprovalService.name);

  constructor(
    private prisma: PrismaClient,
    private approvalHistory: ApprovalHistoryService,
    private notifications: NotificationsService,
    private itemsService: IndentItemsService,
    private bomFulfillment: BomFulfillmentService,
  ) {}

  /**
   * Wrap a transaction body in a per-indent advisory lock so concurrent
   * tech/ceo approvals for the same indent can't race each other.
   */
  private withIndentLock<T>(indentId: string, fn: (tx: any) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (tx) => {
      const key = indentLockKey(indentId);
      // Defensive: re-check the derived key really is an int32 before
      // letting it touch raw SQL. `indentLockKey` already enforces this,
      // but the cost is one comparison vs the cost of an injection bug
      // is the whole DB.
      if (!Number.isInteger(key) || key < 0 || key > 2_147_483_647) {
        throw new Error('Invalid indent lock key');
      }
      try {
        // Parameterized via $queryRaw — same effect as the previous
        // template-literal interpolation, zero injection surface.
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${key}::bigint)`;
      } catch {
        // Non-postgres backends silently skip.
      }
      return fn(tx);
    });
  }

  /**
   * Auto-transition the indent forward once all required approvals are in.
   *   - The department sign-off is whatever `indentApprovalMode` says: the
   *     manager AND the admin, or either one. See `indent-approval-mode.ts`.
   *   - CEO approval is required only while the CEO lane is switched on
   *     (CEO_APPROVAL_REQUIRED=true) AND grandTotal ≥ ₹20,000. By default it is
   *     optional: tech approval alone moves the indent forward.
   * A rejection at any stage kills the indent — including a CEO rejection while
   * the CEO lane is optional, because that's a deliberate "no" from the CEO
   * rather than a signature we stopped asking for.
   */
  /**
   * Has every signature this indent needs arrived — and if so, where does it
   * go next?
   *
   * Reads as the decision it is: resolve the absent-manager case, judge the
   * stages, then hand off to whichever outcome applies. Each outcome below is
   * a method of its own; this one stays short enough to see the shape of.
   *
   *   - The department sign-off is whatever `indentApprovalMode` says: the
   *     manager AND the admin, or either one. See `indent-approval-mode.ts`.
   *   - CEO approval is required only while the CEO lane is switched on
   *     (CEO_APPROVAL_REQUIRED=true) AND grandTotal ≥ ₹20,000. By default it is
   *     optional: tech approval alone moves the indent forward.
   * A rejection at any stage kills the indent — including a CEO rejection while
   * the CEO lane is optional, because that's a deliberate "no" from the CEO
   * rather than a signature we stopped asking for.
   */
  /**
   * Sign an indent raised by its own approver (raiser-approval.util.ts) and
   * move it on exactly as a live approval would — same transition, same
   * status log, same notifications. Used at creation and wherever an edit
   * puts such an indent back to PENDING. Returns whether anything was signed.
   */
  async applyRaiserApproval(tx: any, indentId: string): Promise<boolean> {
    const applied = await reapplyRaiserApproval(tx, indentId);
    if (!applied.tech && !applied.ceo) return false;
    const { createdById } = await tx.indent.findUnique({ where: { id: indentId }, select: { createdById: true } });
    await this.checkAndAutoTransition(tx, indentId, createdById);
    return true;
  }

  private async checkAndAutoTransition(tx: any, indentId: string, performerId: string, reason?: string) {
    const indent = await tx.indent.findUnique({
      where: { id: indentId },
      include: { responsiblePersons: true, department: { select: { indentApprovalMode: true } } },
    });
    if (!indent || indent.status !== 'PENDING') return;

    const techDone = indent.techApprovalStatus;
    const ceoDone = indent.ceoApprovalStatus;
    const mode = indent.department?.indentApprovalMode ?? 'MANAGER_OPTIONAL';

    const stages: ApprovalStages = {
      mode,
      managerStatus: indent.managerApprovalStatus,
      techStatus: techDone,
      managerSkipped: await this.resolveAbsentManagerSkip(tx, indent),
      managerBypassed: !!indent.managerApprovalBypassedById,
    };

    // Does a CEO signature block this indent? False whenever the CEO lane is
    // optional (the default). When it's switched on, ceoApprovalRequiredFor
    // does the fail-closed ≥ ₹20k comparison against a real number — comparing
    // a Prisma Decimal to a primitive relies on string-valueOf coercion, which
    // works today but is fragile across Prisma upgrades.
    const needsCeo = ceoApprovalRequiredFor(indent.grandTotal, indent.currency);

    // Note the CEO arm is NOT gated on needsCeo: if a Super Admin took the
    // trouble to reject, that decision stands even though we no longer *wait*
    // for their approval.
    if (indent.managerApprovalStatus === 'REJECTED' || techDone === 'REJECTED' || ceoDone === 'REJECTED') {
      const rejectedBy = indent.managerApprovalStatus === 'REJECTED' ? 'Manager'
        : techDone === 'REJECTED' ? 'Tech' : 'CEO';
      // A CEO rejection is a separate lane — the department rule never got to
      // decide anything, so there is nothing to record about it.
      if (rejectedBy !== 'CEO') await this.recordApprovalRule(tx, indent, mode);
      await this.rejectIndent(tx, indent, performerId, rejectedBy, reason);
      return;
    }

    const departmentOk = departmentApprovalComplete(stages);
    const ceoOk = needsCeo ? ceoDone === 'APPROVED' : true;
    // Recorded on `departmentOk` alone, not on `departmentOk && ceoOk`: the
    // department rule has done its job the moment the department half is
    // satisfied, even if the indent then sits waiting on a CEO signature.
    // Waiting for the CEO would leave a gap in which the department could be
    // switched and the record would name the wrong rule.
    if (departmentOk) await this.recordApprovalRule(tx, indent, mode);
    if (!departmentOk || !ceoOk) return;

    // Approved. Which hand-off depends on whether procurement has already
    // quoted this once and been bounced for a firm price.
    if (await this.wasPreviouslyQuoted(tx, indentId)) {
      await this.advanceAfterRequoteApproval(tx, indent, performerId);
      return;
    }
    await this.advanceToQuotation(tx, indent, performerId);
  }

  /**
   * An AND department waiting on a manager the requester does not have is a
   * deadlock, and it is the one that actually happened in production. In an
   * Optional department it is no deadlock, but the record still has to say
   * there was no manager rather than "waiting" for one. Asked
   * here rather than at creation time because reporting lines move: the honest
   * question is "is there a manager NOW", at the moment the signature is being
   * waited on. The skip is persisted so the audit trail still says why this
   * indent advanced without a manager's name on it.
   *
   * Returns whether the manager stage counts as passed over.
   */
  private async resolveAbsentManagerSkip(tx: any, indent: any): Promise<boolean> {
    if (
      indent.managerApprovalSkipped ||
      indent.managerApprovalStatus !== 'PENDING' ||
      (await anyManagerCoversUser(tx, indent.createdById))
    ) {
      return indent.managerApprovalSkipped;
    }
    await tx.indent.update({
      where: { id: indent.id },
      data: { managerApprovalSkipped: true },
    });
    // performedById null, NOT the approver: nobody decided to skip the
    // manager — the system worked out that the requester has none. Logged
    // against whoever happened to be approving, it read as their decision.
    // A null performer renders as "by System", which is what this is.
    await this.approvalHistory.logAction(
      tx, 'INDENT', indent.id, 'MANAGER_SKIPPED', null,
      'No manager covers the requester, so there was no manager to approve — the manager stage was passed over.',
    );
    return true;
  }

  /**
   * Record which department rule was in force the first time it actually
   * decides something for this indent, and never touch it again. The mode is
   * read live from the department at every signature, so without this nothing
   * could answer "was this one required to have both?" once somebody flips the
   * department's toggle. Cleared again if a department-stage signature is
   * revoked — see managerApprove / techApprove.
   *
   * Column only — deliberately NOT an ApprovalHistory line. That timeline
   * answers "who acted when, and where did it stall", and nobody acts here:
   * it is the department's standing policy, not a decision. Written as an
   * entry it also had to carry a performer, so it read "by <the admin who
   * just approved>" and credited them with applying a rule they had no part
   * in setting. The record belongs on the indent, not in the story of it.
   */
  private async recordApprovalRule(tx: any, indent: any, mode: string): Promise<void> {
    if (indent.approvalModeApplied) return;
    await tx.indent.update({
      where: { id: indent.id },
      data: { approvalModeApplied: mode },
    });
  }

  /**
   * A rejection at any stage kills the indent: mark it, say so, and unpick
   * everything downstream that was waiting on it.
   */
  private async rejectIndent(tx: any, indent: any, performerId: string, rejectedBy: string, reason?: string) {
    const indentId = indent.id;
    await tx.indent.update({
      where: { id: indentId },
      data: {
        status: IndentStatus.REJECTED,
        currentHolder: 'Rejected',
        holderSince: new Date(),
        ...(reason ? { cancellationReason: reason } : {}),
      },
    });
    await tx.indentStatusLog.create({
      data: { indentId, fromStatus: indent.status, toStatus: 'REJECTED', changedById: performerId, notes: reason || `Rejected by ${rejectedBy}` },
    });

    const recipients = new Set<string>([indent.createdById, ...indent.responsiblePersons.map((rp: any) => rp.userId)]);
    recipients.delete(performerId);
    await this.notifications.createManyNotifications(
      [...recipients].map((userId) => ({
        userId,
        type: 'WARNING' as const,
        title: `Indent not approved — ${indent.serialNo}`,
        message: `Turned down at ${rejectedBy === 'Manager' ? 'manager approval' : rejectedBy === 'Tech' ? 'technical review' : 'CEO approval'}${reason ? `. Reason: ${reason}` : '.'}`,
        relatedEntityId: indentId,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );

    // If this indent was a back-order for one or more component requests, the
    // shortfall won't be fulfilled this way — clear the linkage and notify the
    // affected requestors so they can re-request if still needed.
    const linkedRequests = await tx.componentRequest.findMany({
      where: { backorderIndentId: indentId, qtyShortfall: { gt: 0 } },
      include: { inventoryItem: true },
    });
    await this.notifications.createManyNotifications(
      linkedRequests.map((lr: any) => ({
        userId: lr.createdById,
        type: 'WARNING' as const,
        title: `Won't be reordered — ${lr.serialNo}`,
        message: `The reorder for ${lr.qtyShortfall} × ${lr.inventoryItem?.name || 'item'} wasn't approved. Raise a new request if still needed.`,
        relatedEntityId: lr.id,
        relatedEntityType: 'COMPONENT_REQUEST',
      })),
      tx,
    );
    // Clear the link so the UI no longer dangles. qtyIssued stays as-is (user keeps what they got).
    await tx.componentRequest.updateMany({
      where: { backorderIndentId: indentId },
      data: { qtyShortfall: 0, backorderIndentId: null },
    });

    // If this indent was spawned from a BOM, its rejection may be the last
    // thing the BOM was waiting on. updateStatus() already re-checks BOM
    // completion on the manual cancel/reject path (indents.service.ts:3752);
    // the approval-flow rejection must too, otherwise a BOM whose in-stock
    // lines are all issued but whose procured indent was rejected here stays
    // ROUTED forever. maybeCompleteBom is idempotent + race-safe.
    if (indent.bomListId) {
      await this.bomFulfillment.maybeCompleteBom(tx, indent.bomListId, performerId);
    }
  }

  /**
   * Has procurement already quoted this indent and been bounced back for a
   * firm price? Active-quotation scoped: rejected/superseded quotation
   * allocations stay for audit history but must NOT count as "previously
   * quoted" since the firm price for this round may not exist yet.
   */
  private async wasPreviouslyQuoted(tx: any, indentId: string): Promise<boolean> {
    const activeQ = await tx.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      orderBy: { version: 'desc' },
      select: { id: true },
    });
    const allocCount = await tx.vendorAllocation.count({
      where: activeQ ? { quotationId: activeQ.id } : { indentId },
    });
    return allocCount > 0 && (await tx.indentStatusLog.count({
      where: { indentId, fromStatus: 'QUOTATION_IN_PROGRESS', toStatus: 'PENDING' },
    })) > 0;
  }

  /**
   * Firm-price re-approval: procurement already did the quoting work and
   * submitted for budget once (which triggered the bounce). Don't force them
   * to click "Submit for Budget" a second time; push it straight to Finance.
   */
  private async advanceAfterRequoteApproval(tx: any, indent: any, performerId: string) {
    const indentId = indent.id;
    await tx.indent.update({
      where: { id: indentId },
      data: {
        status: IndentStatus.READY_FOR_PAYMENT,
        approvedAt: new Date(),
        approvedById: performerId,
        currentHolder: 'Procurement Team',
        holderSince: new Date(),
      },
    });
    await tx.indentStatusLog.create({
      data: { indentId, fromStatus: 'PENDING', toStatus: 'READY_FOR_PAYMENT', changedById: performerId, notes: 'Firm-price re-approval complete — back to procurement to select payment method before handoff to Finance' },
    });
    // Nudge Procurement — they need to pick a payment method and
    // hand the file to Finance. (Finance gets pinged later when
    // procurement actually transitions to AWAITING_PAYMENT.)
    const procurement = await tx.user.findMany({ where: { role: 'PROCUREMENT', isActive: true, deletedAt: null }, select: { id: true } });
    await this.notifications.createManyNotifications(
      procurement.map((p: { id: string }) => ({
        userId: p.id,
        type: 'INFO' as const,
        title: `Pick a payment method — ${indent.serialNo}`,
        message: `Re-approved at ${fmtMoney(indent.grandTotal, indent.currency)}. Choose online, wire or cheque, then send to Finance.`,
        relatedEntityId: indentId,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );
  }

  /**
   * First-time approval → hand to procurement for quoting.
   */
  private async advanceToQuotation(tx: any, indent: any, performerId: string) {
    const indentId = indent.id;
    // First-time approval → hand to procurement for quoting.
    await tx.indent.update({
      where: { id: indentId },
      data: {
        status: IndentStatus.QUOTATION_IN_PROGRESS,
        approvedAt: new Date(),
        approvedById: performerId,
        currentHolder: 'Procurement Team',
        holderSince: new Date(),
      },
    });
    await tx.indentStatusLog.create({
      data: { indentId, fromStatus: 'PENDING', toStatus: 'QUOTATION_IN_PROGRESS', changedById: performerId, notes: 'Approved — handed to Procurement for quotation' },
    });

    // Formatted once for both fan-outs below. Zero means "price not set yet",
    // so the two audiences word that differently: Procurement needs to know
    // there is no price to work from, the requester already knows.
    const advMoney = fmtMoneyOrTbd(indent.grandTotal, indent.currency);

    // Notify all PROCUREMENT users that the indent is in their queue.
    // Previously the indent only appeared on their dashboard list — easy
    // to miss in a busy day. With this push, they get a bell ping at
    // hand-off time and can act on it without polling.
    const procurementUsers = await tx.user.findMany({
      where: { role: UserRole.PROCUREMENT, deletedAt: null },
      select: { id: true },
    });
    await this.notifications.createManyNotifications(
      procurementUsers.map((u: { id: string }) => ({
        userId: u.id,
        type: 'INFO' as const,
        title: `New indent to quote — ${indent.serialNo}`,
        message: `Approved${advMoney ? ` · ${advMoney}` : ' (price TBD)'} — ready for vendor quotes.`,
        relatedEntityId: indentId,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );

    // Also tell the people who care — the creator + responsible persons —
    // that it cleared approval. Previously only Procurement was pinged at
    // this milestone, yet these stakeholders ARE notified on every later
    // transition and were promised updates at creation. Staying silent on
    // the biggest step read as "nothing happened". (Drop the approver
    // themselves — they just did it.)
    const stakeholders = new Set<string>([
      indent.createdById,
      ...indent.responsiblePersons.map((rp: any) => rp.userId),
    ]);
    stakeholders.delete(performerId);
    if (stakeholders.size > 0) {
      await this.notifications.createManyNotifications(
        [...stakeholders].map((userId) => ({
          userId,
          type: 'INFO' as const,
          title: `Indent approved — ${indent.serialNo}`,
          message: `Approved${advMoney ? ` · ${advMoney}` : ''} — now with Procurement for quotes.`,
          relatedEntityId: indentId,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
    }
  }

  /**
   * Terminal "approve & advance" housekeeping: when an approval clears a
   * spawned indent for its next stage, the lines the approver REJECTED in the
   * BOM slip (reviewLines) are dropped and the grandTotal is recomputed from
   * the survivors BEFORE the indent moves on — so the recomputed total drives
   * the CEO-threshold decision and procurement seeds from the survivors only.
   *
   * Idempotent across the tech→ceo sequence: the second approval finds no
   * REJECTED lines left and no-ops. Refuses to advance an indent whose every
   * line was rejected — that case must be sent back to the requester instead
   * (the whole-BOM bounce), so we 400 and roll the approval back.
   *
   * Scoped to the initial approval window (PENDING + no vendor allocations);
   * outside it the per-line verdicts are stale and nothing is touched.
   */
  private async dropRejectedLinesOnAdvance(tx: any, indentId: string, performerId: string) {
    const indent = await tx.indent.findUnique({
      where: { id: indentId },
      select: {
        id: true, serialNo: true, status: true,
        _count: { select: { vendorAllocations: true } },
        items: { select: { id: true, total: true, currency: true, reviewStatus: true } },
      },
    });
    if (!indent) return;
    if (indent.status !== 'PENDING' || indent._count.vendorAllocations > 0) return;

    const rejected = indent.items.filter((i: any) => i.reviewStatus === 'REJECTED');
    if (rejected.length === 0) return; // nothing flagged — advance the indent untouched

    const survivors = indent.items.filter((i: any) => i.reviewStatus !== 'REJECTED');
    if (survivors.length === 0) {
      throw new BadRequestException(
        `Every line on ${indent.serialNo} is rejected — send it back to the requester for revision instead of approving.`,
      );
    }

    await tx.indentItem.deleteMany({
      where: { id: { in: rejected.map((i: any) => i.id) }, indentId },
    });
    // Roll up the survivors currency-aware: uniform currency keeps its native
    // sum; a mixed-currency BOM normalises to an INR total (currency='INR') so
    // the CEO-threshold check downstream compares apples to apples.
    const { grandTotal, currency } = this.itemsService.rollupTotals(survivors);
    await tx.indent.update({ where: { id: indentId }, data: { grandTotal, currency } });
    await this.approvalHistory.logAction(
      tx, 'INDENT', indentId, 'LINES_DROPPED', performerId,
      `Dropped ${rejected.length} rejected line${rejected.length === 1 ? '' : 's'} on approval; grand total recomputed to ${currency} ${grandTotal.toLocaleString('en-IN')}`,
    );
  }

  /**
   * Who may line-review a spawned indent in its initial window: the same
   * people who can action its approval. SUPER_ADMIN (the CEO lane) always; an
   * ADMIN only for a department they administer and only if they didn't raise
   * the indent themselves (four-eyes — mirrors the techApprove self-approval
   * guard). Everyone else is forbidden.
   */
  private assertCanReviewIndent(
    currentUser: AuthenticatedUser,
    indent: { createdById: string; departmentId: string },
  ) {
    if (currentUser.role === UserRole.SUPER_ADMIN) return;
    if (currentUser.role === UserRole.ADMIN) {
      const adminDepts = currentUser.adminDepartments?.map((ad: any) => ad.departmentId) || [];
      if (!adminDepts.includes(indent.departmentId)) {
        throw new ForbiddenException('You can only review indents in departments you administer.');
      }
      if (indent.createdById === currentUser.id) {
        throw new ForbiddenException('You cannot review an indent you raised yourself. Ask another admin of this department.');
      }
      return;
    }
    throw new ForbiddenException('Only a department Admin or Super Admin can review indent lines.');
  }

  /**
   * Per-line review of a spawned procurement indent's lines — the indent
   * analogue of BomListsService.reviewLines, surfaced inside the BOM approval
   * slip. The approver ticks a subset of the indent's items and APPROVEs or
   * REJECTs just those, exactly like the BOM per-line review one layer up.
   *
   * Marking is non-destructive and reversible: it only stamps
   * IndentItem.reviewStatus / reviewNote. Nothing is dropped and the grandTotal
   * is left untouched here — REJECTED lines are only removed (and the total
   * recomputed from the survivors) at the terminal "approve & advance" inside
   * techApprove / ceoApprove. REJECT requires a reason (copied onto every line
   * in the batch + pushed to the requester); APPROVE clears any stale note.
   *
   * Only meaningful in the indent's initial approval window — PENDING with no
   * vendor allocations yet. Once procurement starts quoting, the line
   * composition is frozen and the verdicts no longer apply.
   */
  async reviewLines(currentUser: AuthenticatedUser, indentId: string, dto: ReviewIndentLinesDto) {
    const itemIds = [...new Set(dto.itemIds ?? [])];
    if (itemIds.length === 0) {
      throw new BadRequestException('Select at least one line to review.');
    }

    const reject = dto.decision === 'REJECT';
    const reason = (dto.reason ?? '').trim();
    if (reject && !reason) {
      throw new BadRequestException('A rejection reason is required.');
    }

    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      select: {
        id: true, serialNo: true, status: true, createdById: true, departmentId: true,
        bomListId: true,
        _count: { select: { vendorAllocations: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // Initial approval window only — PENDING + no vendor allocations. After
    // procurement starts quoting, the line composition is frozen.
    if (indent.status !== 'PENDING' || indent._count.vendorAllocations > 0) {
      throw new BadRequestException(
        `Cannot review lines on ${indent.serialNo} — it's past the initial approval window (${indent.status}). Line-by-line review is only available before procurement begins quoting.`,
      );
    }

    this.assertCanReviewIndent(currentUser, indent);

    const reviewStatus = reject ? BomLineReviewStatus.REJECTED : BomLineReviewStatus.APPROVED;
    // Clear the note on approve so a previously-rejected line that's now
    // approved doesn't keep showing a stale reason.
    const reviewNote = reject ? reason : null;

    const affected = await this.prisma.$transaction(async (tx) => {
      // ids are scoped to this indent in the where-clause, so a stray id from
      // another indent is a no-op and an all-foreign selection surfaces a 400.
      const r = await tx.indentItem.updateMany({
        where: { id: { in: itemIds }, indentId },
        data: { reviewStatus, reviewNote },
      });
      if (r.count === 0) {
        throw new BadRequestException('None of the selected lines belong to this indent.');
      }
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId,
        reject ? 'LINES_REJECTED' : 'LINES_APPROVED',
        currentUser.id,
        `${reject ? 'Rejected' : 'Approved'} ${r.count} line${r.count === 1 ? '' : 's'} by ${currentUser.name}${reject ? ` — ${reason}` : ''}`,
      );
      return r.count;
    });

    // On reject, ping the requester so they can see which lines were flagged
    // and why, without waiting for the whole-indent verdict. (Approvals are
    // silent — matches the BOM per-line reject notification one layer up.)
    //
    // BUT skip this for BOM-spawned indents: the requester raised a BOM, not an
    // indent, and is notified at the BOM level (the "Sent back for revision —
    // BOM-xxx" message already lists the flagged items). Pinging them at the
    // indent level too produced two notifications for one send-back, split
    // confusingly across "IND-xxx" and "BOM-xxx". Standalone (hand-raised)
    // indents have no BOM layer, so they keep the early per-line ping.
    if (reject && indent.createdById !== currentUser.id && !indent.bomListId) {
      try {
        await this.notifications.createNotification({
          userId: indent.createdById,
          type: 'WARNING',
          title: `Items need revision — ${indent.serialNo}`,
          message: `${currentUser.name} asked for changes to ${affected} item${affected === 1 ? '' : 's'} on ${indent.serialNo}: ${reason}`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        });
      } catch (err) {
        console.error(`[IndentApproval.reviewLines] notify creator failed for ${indent.serialNo}:`, err);
      }
    }

    return this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { items: true },
    });
  }

  /**
   * Pull an indent back to PENDING because an approval was REVOKED, and tell
   * everyone the reversal affects.
   *
   * Revoking used to be completely silent: the row was flipped to PENDING and
   * that was it — no status-log entry, no notification. So an indent that
   * Procurement was actively quoting (or Finance was about to pay) simply
   * vanished from their queue with no explanation, and the audit trail showed
   * no trace of the backwards jump. Both are fixed here.
   *
   * Who gets told:
   *   - the team that was holding it (Procurement or Finance, derived from the
   *     status it's being pulled out of) — actionable WARNING, since work in
   *     progress has to stop,
   *   - the requester + responsible persons, whose indent just moved backwards,
   *   - the approvers who now own it again, so it doesn't sit unnoticed.
   *
   * Returns nothing; the caller has already validated that the revoke is legal.
   */
  /**
   * Admins who can act on a department's indents. AdminDepartment also holds
   * LAB users ("this lab serves this department"), who cannot approve, so the
   * role filter is not optional.
   */
  private async departmentAdminIds(tx: any, departmentId: string): Promise<string[]> {
    const rows = await tx.adminDepartment.findMany({
      where: { departmentId, user: { role: UserRole.ADMIN, isActive: true, deletedAt: null } },
      select: { userId: true },
    });
    return rows.map((r: { userId: string }) => r.userId);
  }

  /**
   * A manager took their approval back while the indent was still with the
   * approvers. This used to tell nobody: the requester had been told
   * "Manager approved" and heard nothing more, and the admin kept a queue item
   * whose basis had changed.
   */
  /**
   * An admin or CEO took their approval back while the indent was still with
   * the approvers. Nothing changes hands, so notifyApprovalRevoked (which
   * tells whoever was HOLDING it) does not apply — and this used to tell
   * nobody, though the requester may already have heard it was approved.
   */
  /**
   * A signature cannot be taken back once money has gone out. An indent split
   * across vendors stays AWAITING_PAYMENT until the last vendor is paid, so the
   * status check above lets a revoke through after one vendor is paid — the
   * indent then dropped to PENDING, where it could be cancelled or deleted with
   * nothing recording the refund owed for the vendor already paid.
   */
  private async assertNoVendorPaid(indent: { id: string; serialNo: string }) {
    const paid = await this.prisma.vendorOrder.count({
      where: { indentId: indent.id, status: { in: ['PAID', 'ORDERED', 'IN_TRANSIT', 'RECEIVED'] } },
    });
    if (paid > 0) {
      throw new BadRequestException(
        `Cannot revoke — ${indent.serialNo} has ${paid === 1 ? 'a vendor' : `${paid} vendors`} already paid. ` +
          'Cancel the indent with a refund instead, so the money is tracked.',
      );
    }
  }

  private async notifyRevokedWhilePending(
    tx: any,
    indent: any,
    performer: AuthenticatedUser,
    who: 'admin' | 'CEO',
    reason?: string,
  ): Promise<void> {
    const rps = await tx.indentResponsiblePerson.findMany({ where: { indentId: indent.id }, select: { userId: true } });
    const recipients = new Set<string>([indent.createdById, ...rps.map((r: { userId: string }) => r.userId)]);
    recipients.delete(performer.id);
    if (recipients.size === 0) return;
    await this.notifications.createManyNotifications(
      [...recipients].map((userId) => ({
        userId,
        type: 'WARNING' as const,
        title: `Approval withdrawn — ${indent.serialNo}`,
        message: `${performer.name} took back their ${who} approval. It is waiting on approvers again.${reason ? ` Reason: ${reason}` : ''}`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );
  }

  private async notifyManagerRevokedEarly(
    tx: any,
    indent: any,
    performer: AuthenticatedUser,
    adminHadSigned: boolean,
    reason?: string,
  ): Promise<void> {
    const because = reason ? ` Reason: ${reason}` : '';
    const admins = (await this.departmentAdminIds(tx, indent.departmentId)).filter((id) => id !== performer.id);
    await this.notifications.createManyNotifications(
      admins.map((userId) => ({
        userId,
        type: 'INFO' as const,
        title: `Manager approval withdrawn — ${indent.serialNo}`,
        message: `${performer.name} took back their approval${adminHadSigned ? ', which clears yours too' : ''}.${because}`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );
    if (indent.createdById !== performer.id) {
      await this.notifications.createNotification({
        userId: indent.createdById,
        type: 'WARNING',
        title: `Manager approval withdrawn — ${indent.serialNo}`,
        message: `${performer.name} took back their approval. It is waiting on approvers again.${because}`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      }, tx);
    }
  }

  private async notifyApprovalRevoked(
    tx: any,
    indent: any,
    performer: AuthenticatedUser,
    lane: 'Manager' | 'Tech' | 'CEO',
    reason?: string,
  ): Promise<void> {
    const fromStatus = indent.status;

    await tx.indentStatusLog.create({
      data: {
        indentId: indent.id,
        fromStatus,
        toStatus: 'PENDING',
        changedById: performer.id,
        notes: `${lane} approval revoked by ${performer.name} — returned to approvals${reason ? `. Reason: ${reason}` : '.'}`,
      },
    });

    // Banner copy rules, applied throughout this file:
    //   - the serial is already in the TITLE, so never repeat it in the body,
    //   - a zero amount means "price not set yet", not "free" — omit it,
    //   - keep the body under ~90 chars or the OS truncates mid-sentence, which
    //     is worse than saying less.
    const money = fmtMoneyOrTbd(indent.grandTotal, indent.currency);
    const amountBit = money ? ` · ${money}` : '';
    const because = reason ? ` Reason: ${reason}` : '';

    // The team that was holding it. PAYMENT_DONE and later aren't reachable —
    // the callers refuse to revoke past AWAITING_PAYMENT — but the map is
    // written from STATUS_HOLDERS so it stays correct if that ever widens.
    const holderRoles: UserRole[] =
      fromStatus === 'AWAITING_PAYMENT' ? [UserRole.FINANCE, UserRole.PROCUREMENT]
      : ['APPROVED', 'QUOTATION_IN_PROGRESS', 'READY_FOR_PAYMENT'].includes(fromStatus) ? [UserRole.PROCUREMENT]
      : [];

    if (holderRoles.length > 0) {
      const holders = await tx.user.findMany({
        where: { role: { in: holderRoles }, isActive: true, deletedAt: null },
        select: { id: true },
      });
      // The Associate Finance user it was assigned to pay is holding it too.
      if (fromStatus === 'AWAITING_PAYMENT' && indent.paymentAssigneeId) holders.push({ id: indent.paymentAssigneeId });
      await this.notifications.createManyNotifications(
        holders
          .filter((u: { id: string }) => u.id !== performer.id)
          .map((u: { id: string }) => ({
            userId: u.id,
            type: 'WARNING' as const,
            title: `Pulled back for approval — ${indent.serialNo}`,
            message: `${performer.name} revoked ${lane} approval${amountBit}. Hold any further work.${because}`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
        tx,
      );
    }

    // The requester + responsible persons — their indent just went backwards.
    const rps = await tx.indentResponsiblePerson.findMany({
      where: { indentId: indent.id },
      select: { userId: true },
    });
    const stakeholders = new Set<string>([indent.createdById, ...rps.map((rp: { userId: string }) => rp.userId)]);
    stakeholders.delete(performer.id);
    if (stakeholders.size > 0) {
      await this.notifications.createManyNotifications(
        [...stakeholders].map((userId) => ({
          userId,
          type: 'WARNING' as const,
          title: `Back with approvers — ${indent.serialNo}`,
          message: `${lane} approval was withdrawn${amountBit}. We'll let you know when it clears.${because}`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
    }

    // The approvers who now own it again: dept admins for the tech lane, Super
    // Admins for the CEO lane. Without this the indent lands back in a queue
    // with nobody told to look at it.
    //
    // A manager revoke clears the admin's signature too (see managerApprove),
    // so the admins are the ones who must act — not the Super Admins, who
    // this used to tell, and who cannot sign the department stage at all.
    const approverIds: string[] = [];
    if (lane === 'Tech' || lane === 'Manager') {
      approverIds.push(...(await this.departmentAdminIds(tx, indent.departmentId)));
    } else {
      const ceos = await tx.user.findMany({
        where: { role: UserRole.SUPER_ADMIN, isActive: true, deletedAt: null },
        select: { id: true },
      });
      approverIds.push(...ceos.map((c: { id: string }) => c.id));
    }
    const toApprovers = [...new Set(approverIds)].filter((id) => id !== performer.id);
    if (toApprovers.length > 0) {
      await this.notifications.createManyNotifications(
        toApprovers.map((userId) => ({
          userId,
          type: 'INFO' as const,
          title: lane === 'Manager' ? `Needs approval again — ${indent.serialNo}` : `Needs ${lane} approval again — ${indent.serialNo}`,
          message: lane === 'Manager'
            ? `${performer.name} withdrew their manager approval${amountBit}, which clears yours too.${because}`
            : `${performer.name} withdrew their ${lane} approval${amountBit}.${because}`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
    }
  }

  /**
   * Name the manager(s) an admin would be going over the head of.
   *
   * The confirm dialog is far more use saying "Nandini S has not approved
   * this yet" than "the manager has not approved this yet" — the admin can
   * tell at a glance whether that person is on leave or simply has not looked
   * yet. Returns null when there is nobody, which the caller treats as "do
   * not raise the warning at all".
   */
  private async describeCoveringManagers(userId: string): Promise<string | null> {
    const links = await this.prisma.managerUser.findMany({
      where: { userId },
      select: { manager: { select: { name: true } } },
    });
    const names = links.map((l: any) => l.manager?.name).filter(Boolean);
    if (names.length) return names.join(', ');

    // No explicit reporting line — fall back to the department tree, which is
    // the other half of `managerCoversUser` and the half people actually
    // maintain.
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { departmentId: true },
    });
    if (!user?.departmentId) return null;
    const tree = await loadDepartmentTree(this.prisma);
    const deptIds = expandWithAncestors([user.departmentId], tree);
    const managers = await this.prisma.user.findMany({
      where: { role: UserRole.MANAGER, isActive: true, departmentId: { in: deptIds } },
      select: { name: true },
      take: 3,
    });
    return managers.length ? managers.map((m: { name: string }) => m.name).join(', ') : null;
  }

  /**
   * Manager Approval — the requester's manager.
   *
   * Depending on the department's `indentApprovalMode` this is either the
   * FIRST of two required signatures (MANAGER_REQUIRED) or a complete
   * approval on its own (MANAGER_OPTIONAL). The manager does the same thing
   * either way; it is the gate that reads the mode, which keeps this method
   * honest when a department is switched over.
   *
   * Scope matches the component-request rule exactly (`managerCoversUser`):
   * a direct report, or anyone in the manager's department or one nested
   * under it. Two different answers to "is this my person" would be a bug
   * waiting to happen.
   *
   * `reason` is REQUIRED when decision === 'REJECTED'.
   */
  async managerApprove(currentUser: AuthenticatedUser, indentId: string, decision: 'APPROVED' | 'REJECTED' | 'PENDING', reason?: string) {
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { department: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    if (decision !== 'PENDING' && indent.managerApprovalStatus !== ApprovalStatus.PENDING) {
      throw new BadRequestException(`Manager approval already ${indent.managerApprovalStatus}`);
    }
    if (decision === 'PENDING' && !['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS', 'AWAITING_PAYMENT'].includes(indent.status)) {
      throw new BadRequestException(`Cannot revoke — Procurement has already progressed this indent (${indent.status})`);
    }
    if (decision === 'PENDING') await this.assertNoVendorPaid(indent);
    // A yes or no only counts while the indent is waiting for it. Once it has
    // moved on, a late decision was stored and then ignored — a CEO "no" after
    // the indent had gone ahead left it going ahead, and a late manager "no"
    // left it stranded. Refused, so the screen says so instead.
    if (decision !== 'PENDING' && indent.status !== 'PENDING') {
      throw new BadRequestException(`${indent.serialNo} has already moved on (${String(indent.status).replace(/_/g, ' ').toLowerCase()}), so this decision can no longer change it. Revoke instead if it should be stopped.`);
    }
    // Only a signature can be taken back. Without this a "revoke" on an indent
    // the manager never signed still ran the whole pull-back below.
    if (decision === 'PENDING' && indent.managerApprovalStatus !== ApprovalStatus.APPROVED) {
      throw new BadRequestException('There is no manager approval on this indent to take back.');
    }
    if (decision === 'REJECTED' && !reason?.trim()) {
      throw new BadRequestException('A reason is required when rejecting an indent.');
    }

    // MANAGER only. An admin signing "as the manager" would collapse an AND
    // department back into one signature from one person, which is the entire
    // thing the mode exists to prevent. SUPER_ADMIN is excluded for the same
    // reason — they have the CEO lane.
    // FINANCE signs as Associate Finance's manager; managerCoversUser below
    // limits them to exactly that.
    if (currentUser.role !== UserRole.MANAGER && currentUser.role !== UserRole.FINANCE) {
      throw new ForbiddenException('Only the requester\'s manager can give manager approval.');
    }
    const covers = await managerCoversUser(this.prisma, currentUser, indent.createdById);
    if (!covers) {
      throw new ForbiddenException(
        'You can only approve indents from your own reports, or from your department and the departments under it.',
      );
    }
    // Four-eyes, same as tech approval: a manager who raised the indent
    // cannot also sign it off.
    if (decision !== 'PENDING' && indent.createdById === currentUser.id) {
      throw new ForbiddenException('You cannot approve an indent you raised yourself. Ask another approver to sign it off.');
    }

    const trimmedReason = reason?.trim();
    return this.withIndentLock(indentId, async (tx) => {
      // Re-read inside the lock — two managers can cover the same requester.
      const fresh = await tx.indent.findUnique({ where: { id: indentId }, select: { managerApprovalStatus: true } });
      if (decision !== 'PENDING' && fresh && fresh.managerApprovalStatus !== ApprovalStatus.PENDING) {
        throw new BadRequestException(`Manager approval already ${fresh.managerApprovalStatus}`);
      }
      await tx.indent.update({
        where: { id: indentId },
        data: {
          managerApprovalStatus: decision as ApprovalStatus,
          managerApprovedById: currentUser.id,
          managerApprovedAt: new Date(),
          managerRejectionReason: decision === 'REJECTED' ? trimmedReason : null,
          // A real signature supersedes an earlier "nobody manages them" skip:
          // somebody turned out to manage them after all.
          ...(decision === 'APPROVED' ? { managerApprovalSkipped: false } : {}),
          // Revoking a department-stage signature un-settles the department
          // half, so the rule it was judged under is no longer a fact about
          // this indent. Mirrors the tech revoke.
          ...(decision === 'PENDING' ? { approvalModeApplied: null } : {}),
        },
      });
      await this.approvalHistory.logAction(
        tx, 'INDENT', indent.id, `MANAGER_${decision}`, currentUser.id,
        `Manager approval: ${decision} by ${currentUser.name}${trimmedReason ? ` — ${trimmedReason}` : ''}`,
      );

      if (decision === 'PENDING') {
        // A manager taking their approval back starts the department stage
        // over: the admin's signature goes with it. Left in place, an indent
        // pulled back from Procurement sat at PENDING with tech already
        // APPROVED — the admin could not approve again ("already APPROVED")
        // and, in an Optional department, nothing re-ran the transition — so
        // it was stuck for good. Now it needs the department's usual
        // sign-offs again, from scratch.
        const adminHadSigned = indent.techApprovalStatus === ApprovalStatus.APPROVED;
        if (adminHadSigned || indent.status !== 'PENDING') {
          await tx.indent.update({
            where: { id: indentId },
            data: {
              status: 'PENDING',
              currentHolder: 'Pending Approvals',
              ...(adminHadSigned ? {
                techApprovalStatus: ApprovalStatus.PENDING,
                techApprovedById: null,
                techApprovedAt: null,
                techApprovedAtAmount: null,
                managerApprovalBypassedById: null,
                managerApprovalBypassedAt: null,
              } : {}),
            },
          });
        }
        if (indent.status !== 'PENDING') {
          await this.notifyApprovalRevoked(tx, indent, currentUser, 'Manager', trimmedReason);
        } else {
          await this.notifyManagerRevokedEarly(tx, indent, currentUser, adminHadSigned, trimmedReason);
        }
      } else {
        await this.checkAndAutoTransition(tx, indentId, currentUser.id, trimmedReason);
      }

      // In an AND department the manager's approval is a handover, not a
      // conclusion — tell the admins the ball is now in their court. Without
      // this the indent lands in their queue with nothing announcing it, which
      // is how the manager stage would quietly become the new bottleneck.
      if (decision === 'APPROVED') {
        const after = await tx.indent.findUnique({
          where: { id: indentId },
          select: { status: true, techApprovalStatus: true, serialNo: true, grandTotal: true, currency: true },
        });
        if (after && after.status === 'PENDING' && after.techApprovalStatus === 'PENDING') {
          const admins = await tx.adminDepartment.findMany({
            where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId, userId: { not: currentUser.id } },
            select: { userId: true },
          });
          const amt = fmtMoneyOrTbd(after.grandTotal, after.currency);
          await this.notifications.createManyNotifications(
            admins.map((ad: { userId: string }) => ({
              userId: ad.userId,
              type: 'INFO' as const,
              title: `Ready for tech approval — ${after.serialNo}`,
              message: `${currentUser.name} approved it as manager${amt ? ` · ${amt}` : ''}. It needs your sign-off next.`,
              relatedEntityId: indentId,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        }
      }

      // Tell the requester when the manager signs — a manager's decision is
      // the first thing that happens to most indents, and silence reads as
      // nothing happening. Not on a rejection: rejectIndent (via the
      // transition above) already sent "Indent not approved" with the reason,
      // and this made it two notices for one decision.
      if (decision === 'APPROVED' && indent.createdById !== currentUser.id) {
        await this.notifications.createNotification({
          userId: indent.createdById,
          type: decision === 'APPROVED' ? 'INFO' : 'WARNING',
          title: `Manager ${decision === 'APPROVED' ? 'approved' : 'did not approve'} — ${indent.serialNo}`,
          message: decision === 'APPROVED'
            ? `${currentUser.name} signed it off.`
            : `${currentUser.name} turned it down${trimmedReason ? `. Reason: ${trimmedReason}` : '.'}`,
          relatedEntityId: indentId,
          relatedEntityType: 'INDENT',
        }, tx);
      }

      return tx.indent.findUnique({ where: { id: indentId } });
    });
  }

  /**
   * Tech Approval — ADMIN only (for their departments). Super Admin has oversight but cannot action.
   * When one admin approves, other admins of that department are notified.
   * `reason` is REQUIRED when decision === 'REJECTED' — the requester sees it inline and in their notification.
   */
  async techApprove(currentUser: AuthenticatedUser, indentId: string, decision: 'APPROVED' | 'REJECTED' | 'PENDING', reason?: string, bypassManagerApproval = false) {
    const indent = await this.prisma.indent.findUnique({ where: { id: indentId }, include: { department: true } });
    if (!indent) throw new NotFoundException('Indent not found');
    if (decision !== 'PENDING' && indent.techApprovalStatus !== ApprovalStatus.PENDING) {
      throw new BadRequestException(`Tech approval already ${indent.techApprovalStatus}`);
    }
    if (decision === 'PENDING' && !['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS', 'AWAITING_PAYMENT'].includes(indent.status)) {
       throw new BadRequestException(`Cannot revoke — Procurement has already progressed this indent (${indent.status})`);
    }
    if (decision === 'PENDING') await this.assertNoVendorPaid(indent);
    // A yes or no only counts while the indent is waiting for it. Once it has
    // moved on, a late decision was stored and then ignored — a CEO "no" after
    // the indent had gone ahead left it going ahead, and a late manager "no"
    // left it stranded. Refused, so the screen says so instead.
    if (decision !== 'PENDING' && indent.status !== 'PENDING') {
      throw new BadRequestException(`${indent.serialNo} has already moved on (${String(indent.status).replace(/_/g, ' ').toLowerCase()}), so this decision can no longer change it. Revoke instead if it should be stopped.`);
    }
    if (decision === 'REJECTED' && !reason?.trim()) {
      throw new BadRequestException('A reason is required when rejecting an indent.');
    }

    // Only ADMIN role users assigned to this department can tech-approve.
    if (currentUser.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Only department Admins can give tech approval');
    }
    const adminDepts = currentUser.adminDepartments?.map((ad: any) => ad.departmentId) || [];
    if (!adminDepts.includes(indent.departmentId)) {
      throw new ForbiddenException('Cannot approve indents outside your managed departments');
    }
    // No self-approval block. An admin's indent in their own department is
    // approved for them when raised (raiser-approval.util.ts), so the only way
    // one is waiting here is that they revoked it themselves — and the hold
    // is theirs to lift. Blocking them would hand it to another admin a
    // one-admin department does not have.

    // Order of signatures, in an AND department only.
    //
    // The manager goes first so the admin is never asked to review something
    // the manager is about to turn down. Revoking (decision === 'PENDING') is
    // exempt: an admin must always be able to take their own signature back,
    // whatever the manager has or hasn't done.
    //
    // In an AND department the manager is expected to sign first. If they
    // have not, the admin is WARNED rather than stopped: the API answers 409
    // with a machine-readable code, the UI asks "approve anyway?", and a
    // second call carrying `bypassManagerApproval` goes through. Revoking
    // (decision === 'PENDING') is exempt — an admin must always be able to
    // take their own signature back.
    let bypassingManager = false;
    // APPROVALS only. A rejection is not "going ahead without the manager's
    // sign-off" — it ends the indent, and it ends it just as dead whether or
    // not the manager had signed. Warning an admin that the manager has not
    // approved yet, before they turn the thing down, is nonsense; blocking it
    // in a REQUIRED department is worse, because the admin would be unable to
    // refuse an indent until somebody else had approved it.
    if (decision === 'APPROVED') {
      // The same function the indent list uses to disable the Approve button,
      // so the button and this check cannot disagree. It also resolves the
      // absent-manager escape: a department requiring a manager the requester
      // does not have never raises the warning — nobody's signature is skipped.
      const gate = await resolveTechApprovalGate(this.prisma, indent);
      if (gate.kind === 'block') throw new BadRequestException(gate.message);
      if (gate.kind === 'confirm') {
        if (!bypassManagerApproval) {
          // 409, not 400: the request is well-formed and the caller is
          // allowed to make it — it conflicts with the department's expected
          // order, and resolving that is the caller's choice to make.
          throw new ConflictException({
            code: 'MANAGER_APPROVAL_PENDING',
            message: gate.message,
            // Named so the confirm dialog can say WHO is being bypassed
            // rather than "the manager" in the abstract.
            details: { managerName: await this.describeCoveringManagers(indent.createdById) },
          });
        }
        // Only a REJECTION needs no bypass record — turning an indent down
        // without the manager harms nobody and changes nothing downstream.
        bypassingManager = decision === 'APPROVED';
      }
    }

    // Vendor-option gate: procurement may have quoted multiple vendor options
    // per item for the admin to choose between. The indent can't be approved
    // until the admin has DECIDED on every option — kept it (committed) or
    // discarded it. Only UNDECIDED options block; discarded rows (isDiscarded)
    // are a made decision and are cleaned up below on approval.
    if (decision === 'APPROVED') {
      const pending = await this.prisma.vendorAllocation.count({
        where: { indentId, isAlternative: true, isDiscarded: false, quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } } },
      });
      if (pending > 0) {
        throw new BadRequestException('Pick the vendor(s) for each item with multiple options before approving (choose vendor + split the quantity).');
      }
    }

    const trimmedReason = reason?.trim();
    return this.withIndentLock(indentId, async (tx) => {
      // Re-read inside the lock to defeat the "two admins read PENDING at once" race.
      const fresh = await tx.indent.findUnique({
        where: { id: indentId },
        select: { techApprovalStatus: true, managerApprovalStatus: true, managerApprovalSkipped: true },
      });
      if (decision !== 'PENDING' && fresh && fresh.techApprovalStatus !== ApprovalStatus.PENDING) {
        throw new BadRequestException(`Tech approval already ${fresh.techApprovalStatus}`);
      }

      // Do not record a bypass of a manager who signed in the meantime.
      //
      // The gate that decided a bypass was needed ran BEFORE this lock. If the
      // manager approved in the window between, the admin is no longer going
      // over anyone's head — and `managerApprovalBypassedById` is not a
      // bookkeeping flag, it is a named record of a decision someone may later
      // be asked to account for. Found by firing both requests at once: the
      // indent ended in the right state, but the history read
      // "MANAGER_APPROVED, MANAGER_BYPASSED", which accuses the admin of
      // something that did not happen.
      if (bypassingManager && fresh
          && (fresh.managerApprovalStatus === ApprovalStatus.APPROVED || fresh.managerApprovalSkipped)) {
        bypassingManager = false;
      }
      await tx.indent.update({
        where: { id: indentId },
        data: {
          techApprovalStatus: decision as ApprovalStatus,
          techApprovedById: currentUser.id,
          techApprovedAt: new Date(),
          // Snapshot the grandTotal the approver is OK-ing. The PO-sourcing gate
          // compares this to the post-quote grandTotal — if procurement re-prices,
          // tech has to re-OK at the firm amount. Clear it on revoke/reject so a
          // stale snapshot can't accidentally re-validate later.
          techApprovedAtAmount: decision === 'APPROVED' ? indent.grandTotal : null,
          techRejectionReason: decision === 'REJECTED' ? trimmedReason : null,
          ...(bypassingManager
            ? { managerApprovalBypassedById: currentUser.id, managerApprovalBypassedAt: new Date() }
            : {}),
          // Revoking clears the bypass with the signature it belonged to —
          // otherwise an admin could revoke, let the manager sign properly,
          // and the indent would still read as having been waived.
          ...(decision === 'PENDING'
            ? {
                managerApprovalBypassedById: null,
                managerApprovalBypassedAt: null,
                // Same reasoning as the bypass above, and the same hazard:
                // approve where the manager is REQUIRED, revoke, let somebody
                // switch the department to optional, re-approve —
                // and the indent would still claim it was held to the
                // stricter rule. The stamp is re-taken when the department
                // half next completes, so null here means "not settled right
                // now", which is the truth.
                approvalModeApplied: null,
              }
            : {}),
        },
      });
      if (bypassingManager) {
        await this.approvalHistory.logAction(
          tx, 'INDENT', indent.id, 'MANAGER_BYPASSED', currentUser.id,
          `${currentUser.name} approved without manager sign-off — the department expects the manager to approve first.`,
        );
        // Tell the manager it happened. They are about to lose the indent from
        // their queue — `managerSignatureOutstanding` drops it the moment the
        // admin signs — and without this it simply vanishes, which reads like
        // the system lost it rather than that somebody went ahead. Says who,
        // so the person whose step was skipped knows who to ask.
        const managerIds = await managersCoveringUser(tx, indent.createdById);
        const toTell = managerIds.filter((id) => id !== currentUser.id);
        if (toTell.length > 0) {
          await this.notifications.createManyNotifications(
            toTell.map((userId) => ({
              userId,
              type: 'WARNING' as const,
              title: `Approved without your sign-off — ${indent.serialNo}`,
              message:
                `${currentUser.name} tech-approved this indent before you had signed it. `
                + `Your sign-off is no longer needed on it.`,
              relatedEntityId: indent.id,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        }
      }
      await this.approvalHistory.logAction(tx, 'INDENT', indent.id, `TECH_${decision}`, currentUser.id, `Tech approval: ${decision} by ${currentUser.name}${trimmedReason ? ` — ${trimmedReason}` : ''}`);
      // On a clearing approval, drop the lines the approver rejected in the
      // BOM slip + recompute the grandTotal before the indent advances. No-op
      // if nothing was flagged; 400s (rolling this approval back) if every
      // line was rejected — that must go back to the requester instead.
      if (decision === 'APPROVED') {
        await this.dropRejectedLinesOnAdvance(tx, indentId, currentUser.id);
        // Now that the admin has signed off, the discarded vendor options are
        // final — hard-delete them. Kept until this moment so an accidental Save
        // during selection stayed fully recoverable; after approval they're gone.
        await tx.vendorAllocation.deleteMany({ where: { indentId, isDiscarded: true } });
      }
      // If revoking, we must aggressively downgrade the overall status back to PENDING if it was anywhere downstream
      if (decision === 'PENDING' && indent.status !== 'PENDING') {
        await tx.indent.update({ where: { id: indentId }, data: { status: 'PENDING', currentHolder: 'Pending Approvals' } });
        // Log the reversal + tell whoever was holding it. Without this the
        // indent silently disappeared from Procurement's/Finance's queue.
        await this.notifyApprovalRevoked(tx, indent, currentUser, 'Tech', trimmedReason);
      } else if (decision === 'PENDING') {
        // Revoked while still with the approvers — nothing moves, but the
        // requester had been told it was approved.
        await this.notifyRevokedWhilePending(tx, indent, currentUser, 'admin', trimmedReason);
      } else {
        await this.checkAndAutoTransition(tx, indentId, currentUser.id, trimmedReason);
      }

      // Tech cleared, but a CEO signature is still outstanding.
      //
      // The "Indent approved" notification lives inside checkAndAutoTransition,
      // which only fires once BOTH signatures are in — so on a high-value indent
      // this step told nobody at all. The requester watched their indent sit at
      // PENDING with no word that half the approval was already done, sometimes
      // for days, while a REJECTION at this very same step was announced
      // immediately. That asymmetry is the bug: silence read as "nothing
      // happened", when in fact it had moved.
      //
      // Deliberately placed in techApprove rather than in the shared transition
      // helper: that helper also runs when the CEO approves, and would re-notify
      // the same people about a step that already happened.
      if (decision === 'APPROVED') {
        const afterTech = await tx.indent.findUnique({
          where: { id: indentId },
          select: { status: true, ceoApprovalStatus: true, serialNo: true, grandTotal: true, currency: true, createdById: true, responsiblePersons: { select: { userId: true } } },
        });
        // Still PENDING means the transition above declined to advance it, and
        // the only reason left after an APPROVED tech decision is the CEO lane.
        if (afterTech && afterTech.status === 'PENDING' && afterTech.ceoApprovalStatus !== 'APPROVED') {
          const waiting = new Set<string>([
            afterTech.createdById,
            ...afterTech.responsiblePersons.map((rp: { userId: string }) => rp.userId),
          ]);
          waiting.delete(currentUser.id);
          if (waiting.size > 0) {
            const amt = fmtMoneyOrTbd(afterTech.grandTotal, afterTech.currency);
            await this.notifications.createManyNotifications(
              [...waiting].map((userId) => ({
                userId,
                type: 'INFO' as const,
                title: `Tech approved — ${afterTech.serialNo}`,
                // Says what the title cannot: who cleared it and what it is
                // waiting on now, so nobody has to open the indent to find out.
                message: `${currentUser.name} cleared it${amt ? ` · ${amt}` : ''}. Now waiting on CEO approval.`,
                relatedEntityId: indentId,
                relatedEntityType: 'INDENT',
              })),
              tx,
            );
          }
        }
      }

      // Notify other admins of the same department (only for APPROVED/REJECTED)
      if (decision !== 'PENDING') {
        const otherAdmins = await tx.adminDepartment.findMany({
          where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId, userId: { not: currentUser.id } },
        });
        await this.notifications.createManyNotifications(
          otherAdmins.map((ad: { userId: string }) => ({
            userId: ad.userId,
            type: 'INFO' as const,
            title: `Indent ${decision === 'APPROVED' ? 'approved' : 'not approved'} — ${indent.serialNo}`,
            // The title already says approved/not approved and which indent. This adds
            // the part it cannot carry: who signed it and for which department.
            message: `${decision === 'APPROVED' ? 'Signed off by' : 'Turned down by'} ${currentUser.name} (${indent.department?.name})${decision === 'REJECTED' && trimmedReason ? `. Reason: ${trimmedReason}` : '.'}`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }

      return tx.indent.findUnique({ where: { id: indentId } });
    });
  }

  /**
   * CEO Approval — SUPER_ADMIN only.
   * `reason` is REQUIRED when decision === 'REJECTED'.
   */
  async ceoApprove(currentUser: AuthenticatedUser, indentId: string, decision: 'APPROVED' | 'REJECTED' | 'PENDING', reason?: string) {
    const indent = await this.prisma.indent.findUnique({ where: { id: indentId } });
    if (!indent) throw new NotFoundException('Indent not found');
    if (decision !== 'PENDING' && indent.ceoApprovalStatus !== ApprovalStatus.PENDING) {
      throw new BadRequestException(`CEO approval already ${indent.ceoApprovalStatus}`);
    }
    if (decision === 'PENDING' && !['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS', 'AWAITING_PAYMENT'].includes(indent.status)) {
       throw new BadRequestException(`Cannot revoke — Procurement has already progressed this indent (${indent.status})`);
    }
    if (decision === 'PENDING') await this.assertNoVendorPaid(indent);
    // A yes or no only counts while the indent is waiting for it. Once it has
    // moved on, a late decision was stored and then ignored — a CEO "no" after
    // the indent had gone ahead left it going ahead, and a late manager "no"
    // left it stranded. Refused, so the screen says so instead.
    if (decision !== 'PENDING' && indent.status !== 'PENDING') {
      throw new BadRequestException(`${indent.serialNo} has already moved on (${String(indent.status).replace(/_/g, ' ').toLowerCase()}), so this decision can no longer change it. Revoke instead if it should be stopped.`);
    }
    if (currentUser.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only Super Admin (CEO) can give CEO approval');
    }
    if (decision === 'REJECTED' && !reason?.trim()) {
      throw new BadRequestException('A reason is required when rejecting an indent.');
    }

    // Segregation of duties for CEO approval — enforce four-eyes ONLY when
    // another SUPER_ADMIN exists to approve. techApprove blocks self-approval
    // outright, but CEO could not: a single-SUPER_ADMIN org would deadlock every
    // ≥₹20k indent the CEO raises (no alternative approver). So block the CEO
    // approving/rejecting their own indent only if at least one other
    // SUPER_ADMIN is available; otherwise allow it to avoid the deadlock.
    if (decision !== 'PENDING' && indent.createdById === currentUser.id) {
      const otherCeoCount = await this.prisma.user.count({
        where: { role: UserRole.SUPER_ADMIN, id: { not: currentUser.id } },
      });
      if (otherCeoCount > 0) {
        throw new ForbiddenException('You cannot CEO-approve an indent you raised yourself. Ask another Super Admin to approve it.');
      }
    }

    const trimmedReason = reason?.trim();
    return this.withIndentLock(indentId, async (tx) => {
      // Re-read inside the lock to defeat the "tech revoke + ceo approve" race.
      const fresh = await tx.indent.findUnique({ where: { id: indentId }, select: { ceoApprovalStatus: true } });
      if (decision !== 'PENDING' && fresh && fresh.ceoApprovalStatus !== ApprovalStatus.PENDING) {
        throw new BadRequestException(`CEO approval already ${fresh.ceoApprovalStatus}`);
      }
      await tx.indent.update({
        where: { id: indentId },
        data: {
          ceoApprovalStatus: decision as ApprovalStatus,
          ceoApprovedById: currentUser.id,
          ceoApprovedAt: new Date(),
          // Snapshot the amount the CEO is OK-ing (see tech-approve note above
          // for the same reasoning — protects against silent re-pricing).
          ceoApprovedAtAmount: decision === 'APPROVED' ? indent.grandTotal : null,
          ceoRejectionReason: decision === 'REJECTED' ? trimmedReason : null,
        },
      });
      await this.approvalHistory.logAction(tx, 'INDENT', indent.id, decision === 'PENDING' ? 'CEO_REVOKED' : `CEO_${decision}`, currentUser.id, `CEO approval: ${decision} by ${currentUser.name}${trimmedReason ? ` — ${trimmedReason}` : ''}`);

      // Same advance-time housekeeping as the tech lane — drop the approver's
      // rejected lines + recompute the total before the indent moves on.
      if (decision === 'APPROVED') {
        await this.dropRejectedLinesOnAdvance(tx, indentId, currentUser.id);
      }
      if (decision === 'PENDING' && indent.status !== 'PENDING') {
        await tx.indent.update({ where: { id: indentId }, data: { status: 'PENDING', currentHolder: 'Pending Approvals' } });
        await this.notifyApprovalRevoked(tx, indent, currentUser, 'CEO', trimmedReason);
      } else if (decision === 'PENDING') {
        await this.notifyRevokedWhilePending(tx, indent, currentUser, 'CEO', trimmedReason);
      } else {
        await this.checkAndAutoTransition(tx, indentId, currentUser.id, trimmedReason);
      }
      return tx.indent.findUnique({ where: { id: indentId } });
    });
  }


  /**
   * Send a reminder notification to the appropriate approver lane.
   *
   *   tech    → dept admins on the indent's department (techApproval gate)
   *   ceo     → SUPER_ADMINs (CEO threshold gate)
   *   finance → users with FINANCE role (the AWAITING_PAYMENT chasers)
   *
   * Unknown reminderType is rejected — previous behaviour silently sent
   * to nobody and returned "Reminder sent to 0 user(s)", which masked
   * the bug + made the frontend toast lie about success.
   */
  async sendReminder(currentUser: AuthenticatedUser, indentId: string, reminderType: 'tech' | 'ceo' | 'finance') {
    // Only someone who can see this indent may chase it: the same rule as
    // opening it (IndentQueryService.findOne). Any manager or admin could
    // remind about any department's indent before (28 Oct), so its approvers
    // were pinged by people with nothing to do with it. Out of scope reads as
    // not found, as it does there.
    const global = currentUser.role === UserRole.SUPER_ADMIN || currentUser.role === UserRole.PROCUREMENT;
    const indent = await this.prisma.indent.findFirst({
      where: global ? { id: indentId } : {
        id: indentId,
        OR: [
          buildDepartmentScope(currentUser, { globalRoles: [UserRole.PROCUREMENT] }),
          { createdById: currentUser.id },
          { responsiblePersons: { some: { userId: currentUser.id } } },
        ],
      },
      include: { department: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // State guard — never fire a "still waiting" reminder for a lane that's
    // already resolved. The UI hides these buttons once a lane is decided, but
    // a stale page could still POST here; without this, finance/approvers got
    // "waiting for your approval" REMINDERs on an indent that was already
    // approved/paid. Skip = truthful error instead of a lie-toast "sent".
    if (reminderType === 'tech' && indent.techApprovalStatus !== 'PENDING') {
      throw new BadRequestException(
        `${indent.serialNo}'s technical approval is already ${indent.techApprovalStatus.toLowerCase()} — no reminder needed.`,
      );
    }
    if (reminderType === 'ceo' && indent.ceoApprovalStatus !== 'PENDING') {
      throw new BadRequestException(
        `${indent.serialNo}'s CEO approval is already ${indent.ceoApprovalStatus.toLowerCase()} — no reminder needed.`,
      );
    }
    if (reminderType === 'finance' && indent.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException(
        `${indent.serialNo} isn't waiting on payment right now (it's ${indent.status.replace(/_/g, ' ').toLowerCase()}) — no reminder needed.`,
      );
    }

    let targetUsers: any[] = [];
    let title = '';
    let message = '';

    // A retired account can't action anything, so it must never be a reminder
    // recipient. The tech lane read adminDepartment rows with NO filter at all
    // — confirmed live: a deactivated dept admin still collected REMINDER rows
    // that nobody would ever act on (and they'd pile up behind the unread
    // throttle). The ceo and finance lanes had the same gap; the same filter is
    // applied to all three so the rule is consistent across the fan-out.
    const ACTIVE_RECIPIENT = { isActive: true, deletedAt: null };

    if (reminderType === 'tech') {
      // The admins who can actually approve it: the department's own, plus a
      // parent department's admin who covers its sub-departments — the same
      // set the approval itself accepts. Reading only exact-department rows
      // missed the parent admin (Firmware's indent, Software's admin).
      const ids = await departmentAdminIds(this.prisma, indent.departmentId);
      targetUsers = ids.length
        ? await this.prisma.user.findMany({ where: { id: { in: ids }, ...ACTIVE_RECIPIENT }, select: SAFE_USER_SELECT })
        : [];
      title = 'Approval reminder';
      message = `Indent ${indent.serialNo} (${indent.department?.name}) is waiting for your technical approval — ${fmtMoney(indent.grandTotal, indent.currency)}.`;
    } else if (reminderType === 'ceo') {
      targetUsers = await this.prisma.user.findMany({ where: { role: UserRole.SUPER_ADMIN, ...ACTIVE_RECIPIENT } });
      title = 'CEO approval reminder';
      message = `Indent ${indent.serialNo} (${indent.department?.name}) is waiting for CEO approval — ${fmtMoney(indent.grandTotal, indent.currency)}.`;
    } else if (reminderType === 'finance') {
      // The person this payment is assigned to, when there is one — not every
      // Finance user. Unassigned (or assigned to someone since deactivated),
      // it is Finance's to pick up, so all of Finance hears.
      const assignee = indent.paymentAssigneeId
        ? await this.prisma.user.findFirst({ where: { id: indent.paymentAssigneeId, ...ACTIVE_RECIPIENT } })
        : null;
      targetUsers = assignee
        ? [assignee]
        : await this.prisma.user.findMany({ where: { role: UserRole.FINANCE, ...ACTIVE_RECIPIENT } });
      title = 'Payment reminder';
      message = `Indent ${indent.serialNo} (${indent.department?.name}) is waiting to be paid — ${fmtMoney(indent.grandTotal, indent.currency)}.`;
    } else {
      throw new BadRequestException(
        `Unknown reminder type "${reminderType}". Use one of: tech, ceo, finance.`,
      );
    }

    // Nobody to chase is its own answer — it used to fall through to "already
    // sent recently", which sent people looking for a reminder that never went.
    if (targetUsers.length === 0) {
      throw new BadRequestException(
        reminderType === 'tech'
          ? `Nobody can give ${indent.serialNo} its technical approval yet — ${indent.department?.name ?? 'its department'} has no active admin. Ask the Super Admin to assign one.`
          : `There is no active ${reminderType === 'ceo' ? 'Super Admin' : 'Finance user'} to remind about ${indent.serialNo}.`,
      );
    }

    // Throttle: skip anyone who already has an UNREAD reminder of this kind for
    // this indent within the cooldown window. Without this, clicking "Remind"
    // (or a double-submit) stacked N identical "Approval reminder" rows — the
    // exact duplicate-reminder bug reported from the field.
    const REMINDER_COOLDOWN_MS = 2 * 60 * 60 * 1000; // 2 hours
    const recentlyReminded = new Set(
      (
        await this.prisma.notification.findMany({
          where: {
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
            type: 'REMINDER',
            title,
            isRead: false,
            createdAt: { gte: new Date(Date.now() - REMINDER_COOLDOWN_MS) },
            userId: { in: targetUsers.map((u) => u.id) },
          },
          select: { userId: true },
        })
      ).map((n) => n.userId),
    );
    const toNotify = targetUsers.filter((u) => !recentlyReminded.has(u.id));
    if (toNotify.length === 0) {
      return { message: 'A reminder was already sent recently — no duplicate created.' };
    }

    try {
      await this.notifications.createManyNotifications(
        toNotify.map((user) => ({
          userId: user.id,
          type: 'REMINDER' as const,
          title,
          message,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        })),
      );
    } catch (err) {
      console.error(`[IndentApproval.sendReminder] reminder fan-out failed:`, err);
    }

    return { message: `Reminder sent to ${toNotify.length} user(s)` };
  }

  /**
   * Boot-time reconciliation for indents that were parked waiting on a CEO
   * signature we no longer require.
   *
   * Turning CEO approval optional changes the RULE, not the stored rows: an
   * indent that was already tech-approved and sitting at PENDING would stay
   * there forever, queued behind a step nobody is going to take. This sweep
   * re-runs the normal transition check on exactly those rows so they move on
   * their own the first time the new build starts.
   *
   * Deliberately narrow and conservative:
   *   - no-ops entirely while CEO approval is REQUIRED,
   *   - only touches status=PENDING + tech APPROVED + ceo PENDING,
   *   - skips anything the CEO actually REJECTED (that decision still stands;
   *     it is not a missing signature),
   *   - attributes the move to the tech approver, since their approval is what
   *     now carries the indent forward,
   *   - reuses checkAndAutoTransition, so the status log, BOM roll-up and
   *     stakeholder notifications are identical to a live approval — no
   *     hand-written SQL shortcut that skips half the side effects.
   *
   * Idempotent and multi-replica safe: each indent is taken under the same
   * per-indent advisory lock as a live approval, and checkAndAutoTransition
   * re-reads and bails unless the row is still PENDING. Never throws — a
   * reconciliation problem must not stop the app from booting.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.reconcileOptionalCeoApprovals();
    } catch (err) {
      this.logger.error('CEO-optional reconciliation failed (app still starting):', err as any);
    }
  }

  async reconcileOptionalCeoApprovals(): Promise<{ scanned: number; advanced: number; skipped: number }> {
    if (isCeoApprovalRequired()) return { scanned: 0, advanced: 0, skipped: 0 };

    const stuck = await this.prisma.indent.findMany({
      where: {
        status: IndentStatus.PENDING,
        techApprovalStatus: ApprovalStatus.APPROVED,
        ceoApprovalStatus: ApprovalStatus.PENDING,
        // ceoApprovedById NULL separates "the CEO was never asked" (sweepable)
        // from "the CEO deliberately revoked their approval" — a revoke stamps
        // ceoApprovedById while setting the status back to PENDING, and that is
        // a HOLD the CEO placed on purpose. Without this the first restart
        // would silently release every such hold and push the indent on to
        // Procurement, which is precisely the decision the CEO reversed.
        ceoApprovedById: null,
        deletedAt: null,
      },
      select: { id: true, serialNo: true, techApprovedById: true },
    });
    if (stuck.length === 0) return { scanned: 0, advanced: 0, skipped: 0 };

    let advanced = 0;
    let skipped = 0;
    for (const indent of stuck) {
      // checkAndAutoTransition stamps approvedById / status-log changedById, both
      // FKs to User — so an indent with no recorded tech approver is left alone
      // rather than moved by a fabricated actor.
      if (!indent.techApprovedById) {
        skipped++;
        continue;
      }
      try {
        await this.withIndentLock(indent.id, (tx) =>
          this.checkAndAutoTransition(tx, indent.id, indent.techApprovedById as string),
        );
        advanced++;
      } catch (err) {
        skipped++;
        this.logger.warn(`Could not advance ${indent.serialNo} past the retired CEO step: ${(err as Error)?.message}`);
      }
    }
    this.logger.log(
      `CEO approval is optional — advanced ${advanced} indent(s) that were waiting on CEO sign-off` +
        (skipped ? `, skipped ${skipped}` : ''),
    );
    return { scanned: stuck.length, advanced, skipped };
  }
}

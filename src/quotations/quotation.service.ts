import { Injectable, BadRequestException, NotFoundException, ForbiddenException, ConflictException, Logger } from '@nestjs/common';
import { PrismaClient, UserRole, IndentStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { NotificationsService } from '../notifications/notifications.service';
import { rollupTotals, ceoApprovalRequiredFor } from '../common/config/thresholds';
import { fmtMoney } from '../common/utils/money.util';
import { NO_RAISER_APPROVAL, reapplyRaiserApproval } from '../indents/raiser-approval.util';
import { requoteAllocationCopy } from './requote-copy.util';

@Injectable()
export class QuotationService {
  private readonly logger = new Logger(QuotationService.name);

  /**
   * Indent statuses from which a firm quote may still be bounced back.
   *
   * Everything here is pre-payment and still live. Rejecting a quote rewinds
   * the indent to QUOTATION_IN_PROGRESS, rewrites `grandTotal`, and resets every
   * IndentItem's qty/unitAmount to the requester's ORIGINAL pre-quote numbers —
   * so allowing it once money has moved would overwrite the record of what was
   * actually bought and paid for.
   *
   * The boundary matches `reopenQuotation`'s REOPENABLE ("once money has moved,
   * re-quoting is no longer a status change"), extended backwards to the states
   * where a DRAFT quotation legitimately exists but no firm quote has been
   * submitted yet.
   *
   * Deliberately excluded: PAYMENT_DONE, ORDERED, IN_TRANSIT,
   * PARTIALLY_RECEIVED, RECEIVED (money has moved), and REJECTED / CANCELLED
   * (rejecting the quote would resurrect a dead indent into procurement's
   * queue).
   */
  private static readonly REJECTABLE_INDENT_STATUSES: IndentStatus[] = [
    IndentStatus.PENDING,
    IndentStatus.APPROVED,
    IndentStatus.QUOTATION_IN_PROGRESS,
    IndentStatus.READY_FOR_PAYMENT,
    IndentStatus.AWAITING_PAYMENT,
  ];

  /** Statuses where the goods are already on their way or in hand. Used only to
   *  word the refusal above precisely. */
  private static readonly FULFILMENT_STATUSES: IndentStatus[] = [
    IndentStatus.ORDERED,
    IndentStatus.IN_TRANSIT,
    IndentStatus.PARTIALLY_RECEIVED,
    IndentStatus.RECEIVED,
  ];

  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
  ) {}

  /**
   * Returns the active (DRAFT or SUBMITTED) quotation for an indent. If none
   * exists, creates a fresh DRAFT mirroring the indent's items. Idempotent.
   *
   * This is what procurement gets when they open the indent for quoting — the
   * editable working copy, separate from the user's original request.
   */
  async getOrCreateActive(indentId: string) {
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { items: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    const active = await this.prisma.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      include: { items: true, vendorAllocations: true },
      orderBy: { version: 'desc' },
    });
    if (active) return active;

    // No active quotation — create a v1 DRAFT mirroring the indent.
    const lastVersion = await this.prisma.quotation.findFirst({
      where: { indentId },
      orderBy: { version: 'desc' },
      select: { version: true },
    });
    const nextVersion = (lastVersion?.version ?? 0) + 1;
    const itemRows = indent.items.map(it => ({
      indentItemId: it.id,
      qty: it.qty,
      unitAmount: it.unitAmount,
      total: it.total,
    }));
    const grand = itemRows.reduce((s, i) => s + Number(i.total), 0);
    return this.prisma.quotation.create({
      data: {
        indentId,
        version: nextVersion,
        status: 'DRAFT',
        grandTotal: grand,
        items: { create: itemRows },
      },
      include: { items: true, vendorAllocations: true },
    });
  }

  /**
   * Bulk-update line items on an active quotation. Body shape:
   *   { items: [{ indentItemId, qty?, unitAmount? }] }
   * Recomputes per-row total + the quotation's grandTotal in one transaction.
   */
  /**
   * Tell the approvers when a price change has INVALIDATED their approval.
   *
   * Re-pricing an indent (saving allocations, picking vendors, editing quotation
   * lines) resets techApprovalStatus / ceoApprovalStatus back to PENDING when
   * the new total no longer matches the amount that was signed off — the
   * "approved at ₹X, now it's ₹Y" guard. That reset was completely silent: the
   * approver's sign-off vanished and nobody was told, so the indent sat waiting
   * on a re-approval no one knew was needed. Same class of bug as the silent
   * revoke, and the same fix — say so.
   *
   * Best-effort: wrapped by the caller's transaction, but a notification must
   * never be the reason a re-pricing fails, so failures are logged and swallowed.
   */
  async notifyApprovalsInvalidated(
    tx: any,
    indentId: string,
    opts: {
      techStale: boolean;
      ceoStale: boolean;
      newTotal: number;
      currency: string;
      actorId?: string;
      actorName?: string;
    },
  ): Promise<void> {
    if (!opts.techStale && !opts.ceoStale) return;
    try {
      const indent = await tx.indent.findUnique({
        where: { id: indentId },
        select: { serialNo: true, departmentId: true },
      });
      if (!indent) return;

      const money = fmtMoney(opts.newTotal, opts.currency);
      const who = opts.actorName ? `${opts.actorName} re-priced` : 'The price of';
      const recipients = new Set<string>();

      if (opts.techStale) {
        const deptAdmins = await tx.adminDepartment.findMany({
          where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId },
          select: { userId: true },
        });
        for (const ad of deptAdmins) recipients.add(ad.userId);
      }
      // Only when a CEO signature is actually required at this price. With CEO
      // approval switched off (or the new total under the threshold) nothing
      // waits on the CEO, and "needs signing off again" told them otherwise.
      if (opts.ceoStale && ceoApprovalRequiredFor(opts.newTotal, opts.currency)) {
        const ceos = await tx.user.findMany({
          where: { role: UserRole.SUPER_ADMIN, isActive: true, deletedAt: null },
          select: { id: true },
        });
        for (const c of ceos) recipients.add(c.id);
      }
      if (opts.actorId) recipients.delete(opts.actorId);
      if (recipients.size === 0) return;

      await this.notifications.createManyNotifications(
        [...recipients].map((userId) => ({
          userId,
          type: 'WARNING' as const,
          title: `Approve again at the new price — ${indent.serialNo}`,
          message: `${who} to ${money} — different from what was approved, so it needs signing off again.`,
          relatedEntityId: indentId,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
    } catch (e) {
      // Never let the notification break the re-pricing that triggered it.
      this.logger.warn(`Could not notify approvers of an invalidated approval on ${indentId}: ${(e as Error)?.message}`);
    }
  }

  async updateItems(currentUser: AuthenticatedUser, quotationId: string, items: { indentItemId: string; qty?: number; unitAmount?: number }[]) {
    const quotation = await this.prisma.quotation.findUnique({ where: { id: quotationId }, include: { items: true }});
    if (!quotation) throw new NotFoundException('Quotation not found');
    // DRAFT and SUBMITTED are both editable by procurement. Editing a
    // SUBMITTED quotation = "we're iterating again", so we flip it back to
    // DRAFT (which hides the firm quote from approvers again until the next
    // Finalise click promotes it back to SUBMITTED). Anything past those
    // states (REJECTED / APPROVED / SUPERSEDED) is terminal — block the edit.
    if (quotation.status !== 'DRAFT' && quotation.status !== 'SUBMITTED') {
      throw new BadRequestException(`Cannot edit a quotation in ${quotation.status} status`);
    }

    return this.prisma.$transaction(async (tx) => {
      // If we were SUBMITTED, demote back to DRAFT before applying edits so
      // the approver UI hides the (now-stale) firm quote while procurement
      // iterates.
      if (quotation.status === 'SUBMITTED') {
        await tx.quotation.update({
          where: { id: quotationId },
          data: { status: 'DRAFT', submittedAt: null, submittedById: null },
        });
      }
      const byIndentItem = new Map(quotation.items.map(i => [i.indentItemId, i]));
      // Track which lines had their unit price edited — those vendor
      // allocations need to stay in sync. Qty-only edits don't drift pricing
      // so they're fine on their own.
      const priceTouchedItemIds = new Set<string>();
      for (const patch of items) {
        const row = byIndentItem.get(patch.indentItemId);
        if (!row) {
          throw new BadRequestException(`Quotation has no line for indent item ${patch.indentItemId}`);
        }
        const qty = patch.qty !== undefined ? Number(patch.qty) : Number(row.qty);
        const unitAmount = patch.unitAmount !== undefined ? Number(patch.unitAmount) : Number(row.unitAmount);
        // Same caps as the indent-create DTO. Without these caps,
        // procurement could push qty × unitAmount past the
        // Decimal(14,2) grandTotal column ceiling and get a 500. The
        // create flow already enforces these; the quotation-edit flow
        // did not.
        if (!Number.isFinite(qty) || qty < 0 || qty > 100_000) {
          throw new BadRequestException('qty must be between 0 and 1,00,000');
        }
        if (!Number.isFinite(unitAmount) || unitAmount < 0 || unitAmount > 10_000_000) {
          throw new BadRequestException('unitAmount must be between 0 and 1,00,00,000');
        }
        if (patch.unitAmount !== undefined && Number(patch.unitAmount) !== Number(row.unitAmount)) {
          priceTouchedItemIds.add(patch.indentItemId);
        }
        await tx.quotationItem.update({
          where: { id: row.id },
          data: { qty, unitAmount, total: qty * unitAmount },
        });
      }

      // Keep vendor allocations in sync with edited line prices. Without this,
      // the inline "edit price" path and the "save allocations" path become
      // two divergent sources of truth — exactly the bug we hit on IND-002,
      // where the price was edited to ₹10k but the vendor allocation stayed
      // at ₹20k, and the bounce gate (which I made read the firm price from
      // vendor allocations) silently used the stale number.
      //
      // Sync rule: for each item whose unitPrice was edited, update every
      // VendorAllocation row on that item's line to the new unitPrice and
      // recompute its total = allocatedQty * newUnitPrice. This is correct
      // for the single-vendor case (>95% of indents) and "fair enough" for
      // multi-vendor cases (they get equalised to the new line price; if
      // procurement needs per-vendor pricing they can adjust in the panel
      // afterwards and Save Allocations will overwrite the sync).
      for (const itemId of priceTouchedItemIds) {
        const newPrice = Number(byIndentItem.get(itemId)?.unitAmount ?? 0);
        // Re-read patch value because the in-memory copy is stale.
        const patch = items.find(p => p.indentItemId === itemId);
        const finalPrice = patch?.unitAmount !== undefined ? Number(patch.unitAmount) : newPrice;
        const allocs = await tx.vendorAllocation.findMany({
          where: { quotationId, indentItemId: itemId },
          select: { id: true, allocatedQty: true },
        });
        for (const a of allocs) {
          await tx.vendorAllocation.update({
            where: { id: a.id },
            data: {
              unitPrice: finalPrice,
              total: Number(a.allocatedQty) * finalPrice,
            },
          });
        }
      }

      // Re-sum grandTotal across all lines — currency-aware. Each QuotationItem
      // derives its currency from the linked IndentItem (the quote has no
      // currency column of its own). Uniform currency → native sum; a mixed-
      // currency quote → INR-normalised total so the bounce gate compares like
      // for like.
      const refreshed = await tx.quotationItem.findMany({
        where: { quotationId },
        include: { indentItem: { select: { currency: true } } },
      });
      const roll = rollupTotals(
        refreshed.map((i: any) => ({ total: i.total, currency: i.indentItem?.currency })),
      );
      const grand = roll.grandTotal;
      const updated = await tx.quotation.update({
        where: { id: quotationId },
        data: { grandTotal: grand },
        include: { items: true, vendorAllocations: true },
      });
      // Mirror to the parent indent so the bounce gate, dashboards, and
      // approval views all read the same number.
      // ALSO: invalidate any prior approval whose recorded amount no longer
      // matches the new firm total. Without this, an indent raised at a
      // sub-threshold ask (or even Price TBD) that gets quoted into ≥ ₹20k
      // territory keeps showing "CEO APPROVED" from the create-time pre-stamp
      // or an earlier sign-off at a different number. The bounce gate at
      // finalise time always catches this, but we eagerly reset here so the
      // UI stops lying about approval state during the quote cycle itself.
      const parent = await tx.indent.findUnique({
        where: { id: quotation.indentId },
        select: {
          techApprovedAtAmount: true,
          techApprovalStatus: true,
          ceoApprovedAtAmount: true,
          ceoApprovalStatus: true,
        },
      });
      const techStaleAmount = parent?.techApprovalStatus === 'APPROVED' &&
        parent?.techApprovedAtAmount != null &&
        Number(parent.techApprovedAtAmount).toFixed(2) !== grand.toFixed(2);
      const ceoStaleAmount = parent?.ceoApprovalStatus === 'APPROVED' &&
        (parent?.ceoApprovedAtAmount == null ||
         Number(parent.ceoApprovedAtAmount).toFixed(2) !== grand.toFixed(2));
      await tx.indent.update({
        where: { id: quotation.indentId },
        data: {
          grandTotal: grand,
          currency: roll.currency,
          ...(techStaleAmount ? {
            techApprovalStatus: 'PENDING',
            techApprovedById: null,
            techApprovedAt: null,
            techApprovedAtAmount: null,
          } : {}),
          ...(ceoStaleAmount ? {
            ceoApprovalStatus: 'PENDING',
            ceoApprovedById: null,
            ceoApprovedAt: null,
            ceoApprovedAtAmount: null,
          } : {}),
        },
      });
      // An indent raised by its own approver re-signs at the new price — no
      // queue to put it back in, nobody to tell.
      const resigned = (techStaleAmount || ceoStaleAmount)
        ? await reapplyRaiserApproval(tx, quotation.indentId)
        : NO_RAISER_APPROVAL;
      // The reset above silently wiped an approval — tell the approvers.
      await this.notifyApprovalsInvalidated(tx, quotation.indentId, {
        techStale: !!techStaleAmount && !resigned.tech,
        ceoStale: !!ceoStaleAmount && !resigned.ceo,
        newTotal: grand,
        currency: roll.currency,
        actorId: currentUser.id,
        actorName: currentUser.name,
      });
      return updated;
    });
  }

  /**
   * Admin / CEO rejecting a firm QUOTE (not the indent itself).
   *
   * Semantics: the user's original request stays alive. Only procurement's
   * quote is bounced back with a reason — procurement re-quotes from scratch.
   * Conflating this with "tech-reject the indent" was killing valid requests
   * just because the price was wrong.
   *
   * Effects:
   *   - Quotation.status → REJECTED, reason stored in notes
   *   - Indent.status → QUOTATION_IN_PROGRESS (back into procurement's queue)
   *   - Tech AND CEO approval both reset to PENDING, with their approver,
   *     timestamp and `*ApprovedAtAmount` cleared — so the indent goes back
   *     through the approval chain at whatever the next firm price turns out
   *     to be. (This block previously claimed tech approval was re-stamped as
   *     APPROVED; the code has always reset it. See the write below.)
   *   - Procurement team gets a WARNING notification with the reason.
   *
   * Precondition: the INDENT must still be pre-payment (see
   * REJECTABLE_INDENT_STATUSES). The quotation's own DRAFT/SUBMITTED check is
   * not sufficient on its own — nothing ever promotes a Quotation to APPROVED,
   * so that check never stops being true, and without the indent check a paid
   * or delivered indent could be rewound and its real figures overwritten.
   */
  async rejectQuotation(currentUser: AuthenticatedUser, quotationId: string, reason: string) {
    const trimmed = (reason || '').trim();
    if (!trimmed) {
      throw new BadRequestException('A reason is required when rejecting a firm quote.');
    }
    const quotation = await this.prisma.quotation.findUnique({
      where: { id: quotationId },
      include: { indent: { select: { id: true, serialNo: true, status: true, departmentId: true, createdById: true, grandTotal: true, currency: true }}},
    });
    if (!quotation) throw new NotFoundException('Quotation not found');
    if (!['DRAFT', 'SUBMITTED'].includes(quotation.status)) {
      throw new BadRequestException(`Cannot reject a quotation in ${quotation.status} status`);
    }

    // Department scope for ADMIN — a dept admin can only bounce quotes for
    // indents in departments they administer (rejecting resets tech/CEO
    // approval, so an unscoped ADMIN could disrupt any dept's procurement).
    // SUPER_ADMIN is org-wide.
    if (currentUser.role === UserRole.ADMIN) {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(quotation.indent.departmentId)) {
        throw new ForbiddenException('You can only reject quotes for indents in departments you administer.');
      }
    }

    // The indent's own status was never checked here, only the quotation's —
    // and nothing in the codebase ever moves a Quotation to APPROVED, so the
    // DRAFT/SUBMITTED precondition above stays true for the entire life of an
    // indent. The result was that a paid or delivered indent could have its
    // quote bounced: 26 live indents (24 RECEIVED, 2 PAYMENT_DONE) were in
    // exactly that state, and rejecting one would have rewritten its
    // grandTotal from what was actually paid to the requester's pre-quote ask
    // (IND-027: 2,850.24 -> 11,400.96; IND-032: 556.00 -> 0.00), reset every
    // line's qty/unitAmount, wiped both approvals, and dropped a terminal
    // indent back into procurement's queue.
    if (!QuotationService.REJECTABLE_INDENT_STATUSES.includes(quotation.indent.status)) {
      const why =
        quotation.indent.status === IndentStatus.PAYMENT_DONE
          ? 'payment has already been made'
          : QuotationService.FULFILMENT_STATUSES.includes(quotation.indent.status)
            ? `the order is already ${quotation.indent.status.toLowerCase().replace(/_/g, ' ')}`
            : `it is ${quotation.indent.status}`;
      throw new BadRequestException(
        `Cannot send back the quote for ${quotation.indent.serialNo} — ${why}. ` +
          'A quote can only be bounced before payment; rejecting it now would overwrite what was actually purchased.',
      );
    }

    const fromStatus = quotation.indent.status;

    await this.prisma.$transaction(async (tx) => {
      // Work out the rewind values FIRST, from reads only, so the claim below
      // is the first mutation this transaction makes.
      //
      // The reset puts IndentItem.qty/unitAmount/total back to the original
      // snapshot and rewrites the indent's grandTotal to match, so the modal
      // doesn't show a stale "(quotation v1)" total after a rejection —
      // procurement starts the next cycle from the user's original ask.
      const indentItems = await tx.indentItem.findMany({ where: { indentId: quotation.indentId }});
      let originalGrandTotal = 0;
      const freshItems: { indentItemId: string; qty: number; unitAmount: number; total: number }[] = [];
      const lineResets: { id: string; qty: number; unitAmount: number; total: number }[] = [];
      for (const it of indentItems) {
        const origQty = it.originalQty != null ? Number(it.originalQty) : Number(it.qty);
        const origUnit = it.originalUnitAmount != null ? Number(it.originalUnitAmount) : Number(it.unitAmount);
        const origTotal = origQty * origUnit;
        originalGrandTotal += origTotal;
        freshItems.push({ indentItemId: it.id, qty: origQty, unitAmount: origUnit, total: origTotal });
        lineResets.push({ id: it.id, qty: origQty, unitAmount: origUnit, total: origTotal });
      }

      // 1. Claim the indent atomically, re-asserting the status inside the
      //    transaction. The check before the transaction is not enough on its
      //    own: Finance marking this indent paid in the same instant would
      //    otherwise slip between that read and this write, and the reject
      //    would then overwrite a paid indent's figures anyway. Mirrors
      //    reopenQuotation's claim. Only one of the two callers wins.
      //
      //    Both approvals reset to PENDING — bouncing the firm quote means
      //    neither Tech nor CEO has signed off on the current state, so the
      //    next quote procurement submits runs through fresh approvals.
      const claim = await tx.indent.updateMany({
        where: {
          id: quotation.indentId,
          status: { in: QuotationService.REJECTABLE_INDENT_STATUSES },
        },
        data: {
          status: 'QUOTATION_IN_PROGRESS',
          currentHolder: 'Procurement Team',
          holderSince: new Date(),
          grandTotal: originalGrandTotal,
          techApprovalStatus: 'PENDING',
          techApprovedById: null,
          techApprovedAt: null,
          techApprovedAtAmount: null,
          ceoApprovalStatus: 'PENDING',
          ceoApprovedById: null,
          ceoApprovedAt: null,
          ceoApprovedAtAmount: null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `${quotation.indent.serialNo} was just acted on by someone else — refresh and try again.`,
        );
      }

      // 2. Reject the quotation + record the reason.
      await tx.quotation.update({
        where: { id: quotationId },
        data: { status: 'REJECTED', notes: `Rejected by ${currentUser.name}: ${trimmed}` },
      });

      // 3. Put the lines back to the original snapshot.
      for (const r of lineResets) {
        await tx.indentItem.update({
          where: { id: r.id },
          data: {
            qty: r.qty,
            unitAmount: r.unitAmount,
            total: r.total,
            // assignedToUserQty was a stock-up decision tied to the rejected
            // quote; clear it so the next quotation starts neutral.
            assignedToUserQty: null,
          },
        });
      }
      // 4. Open a fresh DRAFT quotation (next version) mirroring the reset
      //     original items. Without this, finalising again would find no
      //     active quotation and fall back to summing rejected allocations by
      //     indentId — bouncing the indent to PENDING with no SUBMITTED quote
      //     (the zombie state). A clean DRAFT gives procurement a surface to
      //     re-quote into and keeps the active-quotation invariant intact.
      const newQuotation = await tx.quotation.create({
        data: {
          indentId: quotation.indentId,
          version: quotation.version + 1,
          status: 'DRAFT',
          grandTotal: originalGrandTotal,
          items: { create: freshItems },
        },
      });
      // 5. Carry the rejected version's vendor allocations onto the new DRAFT
      //     so a re-quote does NOT wipe procurement's vendor sourcing plan
      //     (vendor names, contacts, prices, per-item splits). Only the
      //     quote-time fields copy: vendorOrderId resets to null (no order
      //     placed on a re-quote) and the post-ORDERED delivery fields are left
      //     at their defaults. allocatedQty/unitPrice carry as-is — the next
      //     saveAllocations re-rolls each QuotationItem total from these, so any
      //     transient mismatch against the reset original "ask" self-heals on
      //     procurement's first save.
      const priorAllocations = await tx.vendorAllocation.findMany({
        where: { quotationId: quotation.id },
      });
      if (priorAllocations.length > 0) {
        await tx.vendorAllocation.createMany({
          data: priorAllocations.map((a) => requoteAllocationCopy(a, newQuotation.id)),
        });
      }
      // 6. Timeline entry so the indent's history shows the rejection.
      await tx.indentStatusLog.create({
        data: {
          indentId: quotation.indentId,
          // The indent's REAL status before the bounce. This was hardcoded to
          // 'PENDING', so the timeline claimed every rejection came from
          // PENDING no matter where the indent actually was.
          fromStatus,
          toStatus: 'QUOTATION_IN_PROGRESS',
          changedById: currentUser.id,
          notes: `Quotation v${quotation.version} rejected — ${trimmed}. Procurement to re-quote.`,
        },
      });
    });

    // 7. Notify procurement team with the reason.
    const procurement = await this.prisma.user.findMany({
      where: { role: 'PROCUREMENT', isActive: true, deletedAt: null },
      select: { id: true },
    });
    await this.notifications.createManyNotifications(
      procurement.map((u) => ({
        userId: u.id,
        type: 'WARNING' as const,
        title: `Quote sent back — ${quotation.indent.serialNo}`,
        message: `${fmtMoney(quotation.grandTotal, quotation.indent.currency)} turned down by ${currentUser.name} — ${trimmed}. Please put together a new quote.`,
        relatedEntityId: quotation.indentId,
        relatedEntityType: 'INDENT',
      })),
    );
    return { ok: true, quotationId, indentId: quotation.indentId };
  }
}

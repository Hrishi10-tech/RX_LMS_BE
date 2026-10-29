import { Injectable, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { QuotationService } from '../quotations/quotation.service';
import { rollupTotals, rollupWithVendorGst, isAllowedCurrency, ALLOWED_CURRENCIES } from '../common/config/thresholds';
import { lineTotalDec } from '../common/utils/money.util';
import { NO_RAISER_APPROVAL, reapplyRaiserApproval } from '../indents/raiser-approval.util';

@Injectable()
export class VendorAllocationService {
  constructor(
    private prisma: PrismaClient,
    private quotationService: QuotationService,
  ) {}

  /**
   * Save allocations for an indent. Operates on the indent's *active Quotation*
   * — the indent itself stays frozen as the user's original request; the
   * quotation is procurement's working version that allocations attach to.
   *
   * When allocations are saved, each QuotationItem's unitAmount + total are
   * resynced to the weighted-average price from its vendor rows. Quotation
   * grandTotal is then mirrored onto the Indent so all downstream code keeps
   * reading a consistent number.
   */
  async saveAllocations(currentUser: AuthenticatedUser, indentId: string, allocations: { indentItemId: string; vendorName: string; vendorContact?: string; allocatedQty: number; unitPrice?: number; gstPercentage?: number; shippingCost?: number; isAlternative?: boolean; quotedEtaDate?: string | null; quotedEtaHasTime?: boolean; currency?: string; unit?: string; notes?: string; url?: string }[]) {
    const indent = await this.prisma.indent.findUnique({ where: { id: indentId }, include: { items: true }});
    if (!indent) throw new NotFoundException('Indent not found');
    if (indent.status !== 'APPROVED' && indent.status !== 'QUOTATION_IN_PROGRESS') {
      // More specific error so procurement understands WHY they can't edit:
      // if it's PENDING they're waiting on admin re-approval of a firm quote
      // they already submitted; if it's something else (paid, ordered, etc.)
      // it's just too late to change.
      if (indent.status === 'PENDING') {
        throw new BadRequestException(
          `Cannot edit allocations — indent ${indent.serialNo} is pending re-approval at the firm quote you submitted. Wait for admin to approve before editing further.`,
        );
      }
      throw new BadRequestException(
        `Cannot edit allocations — indent ${indent.serialNo} is in ${indent.status.replace(/_/g, ' ').toLowerCase()} status (no longer in procurement's queue).`,
      );
    }

    // Get or create the active draft quotation. From this point on validation
    // + rollups happen against QuotationItem, not IndentItem.
    const quotation = await this.quotationService.getOrCreateActive(indentId);

    // Validate: allocated qty per quotation item must not exceed the quotation's qty.
    // Also block negative/zero qty + negative/over-cap unit price. Without these,
    // a rogue procurement user could submit allocatedQty=-5 / unitPrice=-1000
    // and drive the indent's grandTotal below the CEO approval threshold.
    // Confirmed live during round 5: nothing else gated the numbers, allocations
    // accepted whatever was sent.
    const UNIT_AMOUNT_CAP = 10_000_000;
    const QTY_CAP = 100_000;
    const qItemByIndentItem = new Map(quotation.items.map((qi: any) => [qi.indentItemId, qi]));
    // Per-vendor unit defaults from the indent item's unit but is editable per
    // row. This map gives us that fallback when a row omits the unit.
    const unitByItem = new Map(indent.items.map((i: any) => [i.id, i.unit]));
    const qtyByItem = new Map<string, number>();
    for (const a of allocations) {
      const qi: any = qItemByIndentItem.get(a.indentItemId);
      if (!qi) throw new BadRequestException(`Quotation has no line for indent item ${a.indentItemId}`);
      const allocQty = Number(a.allocatedQty);
      if (!Number.isFinite(allocQty) || allocQty <= 0 || allocQty > QTY_CAP) {
        throw new BadRequestException(`allocatedQty must be more than 0 and at most ${QTY_CAP.toLocaleString('en-IN')} for ${a.vendorName || 'vendor'}.`);
      }
      // Unit price is MANDATORY on every vendor row — a quote line with no
      // price (or ₹0) is not a real quote and must never reach approval /
      // payment. Hard requirement server-side too, so an API caller can't skip
      // the frontend's block. (ETA + GST stay optional — legitimately unknown /
      // exempt.)
      const up = Number(a.unitPrice);
      if (a.unitPrice === undefined || a.unitPrice === null || !Number.isFinite(up) || up <= 0) {
        throw new BadRequestException(`Unit price is required (greater than 0) for ${a.vendorName || 'vendor'}.`);
      }
      if (up > UNIT_AMOUNT_CAP) {
        throw new BadRequestException(`unitPrice must be at most ${UNIT_AMOUNT_CAP.toLocaleString('en-IN')} for ${a.vendorName || 'vendor'}.`);
      }
      const vName = String(a.vendorName ?? '').trim();
      if (!vName) {
        throw new BadRequestException('Vendor name is required on every allocation row.');
      }
      a.vendorName = vName;
      // Per-vendor currency. Normalise + validate against the allowed set so a
      // dirty/unknown code can't slip past and silently total as 1:1 INR.
      // Missing → INR (the column default + the common single-currency case).
      const cur = String(a.currency || 'INR').toUpperCase().trim();
      if (!isAllowedCurrency(cur)) {
        throw new BadRequestException(`currency must be one of ${ALLOWED_CURRENCIES.join(', ')} for ${vName}.`);
      }
      a.currency = cur;
      // Only the COMMITTED (suggested-split) rows count toward the line qty.
      // Alternatives are options the admin may pick later, each possibly sized
      // for the full line qty, so summing them would false-trip the cap.
      if (!a.isAlternative) {
        qtyByItem.set(a.indentItemId, (qtyByItem.get(a.indentItemId) || 0) + allocQty);
      }
    }
    for (const [itemId, totalAllocated] of qtyByItem) {
      const qi: any = qItemByIndentItem.get(itemId)!;
      if (totalAllocated > Number(qi.qty)) {
        const indentItem = indent.items.find(i => i.id === itemId);
        throw new BadRequestException(`Item "${indentItem?.name ?? itemId}": allocated ${totalAllocated} exceeds quotation qty ${qi.qty}`);
      }
    }

    // Delete-then-recreate inside a single transaction.
    const result = await this.prisma.$transaction(async (tx) => {
      // If the quotation was SUBMITTED, procurement is iterating again →
      // flip back to DRAFT so the approver UI hides the firm quote until
      // the next Finalise promotes it back to SUBMITTED. Mirrors the
      // behaviour in quotation.service.updateItems.
      if (quotation.status === 'SUBMITTED') {
        await tx.quotation.update({
          where: { id: quotation.id },
          data: { status: 'DRAFT', submittedAt: null, submittedById: null },
        });
      }
      await tx.vendorAllocation.deleteMany({ where: { quotationId: quotation.id }});
      const rows = [];
      // The per-item + grand-total rollups are recomputed from the persisted
      // committed rows by resyncQuotationTotalsTx below (which excludes
      // alternatives), so the create loop just persists each row.
      for (const a of allocations) {
        const qi: any = qItemByIndentItem.get(a.indentItemId)!;
        const unitPrice = a.unitPrice ?? Number(qi.unitAmount);
        const total = lineTotalDec(a.allocatedQty, unitPrice);
        const currency = a.currency || 'INR';
        const alloc = await tx.vendorAllocation.create({
          data: {
            indentId,                       // legacy denormalised reference, still useful for lookups
            quotationId: quotation.id,      // canonical parent
            indentItemId: a.indentItemId,
            vendorName: a.vendorName,
            vendorContact: a.vendorContact || null,
            allocatedQty: a.allocatedQty,
            unitPrice,
            total,
            // Per-vendor GST rate. Stored on every row of the group (the UI edits
            // it once per vendor); the group's rate is applied to its subtotal at
            // order-materialisation + grand-total rollup. Absent → null (0%).
            gstPercentage: (a.gstPercentage != null && Number.isFinite(Number(a.gstPercentage)))
              ? Number(a.gstPercentage)
              : null,
            // Per-vendor shipping, stored the same way as the GST rate.
            shippingCost: (a.shippingCost != null && Number.isFinite(Number(a.shippingCost)) && Number(a.shippingCost) > 0)
              ? Number(a.shippingCost)
              : null,
            // Alternative option (admin-choosable) vs committed suggested split.
            isAlternative: a.isAlternative === true,
            // Quote-time ETA estimate for this vendor option (decision factor).
            quotedEtaDate: a.quotedEtaDate ? new Date(a.quotedEtaDate) : null,
            quotedEtaHasTime: a.quotedEtaHasTime === true,
            currency,
            // Editable per-row unit; fall back to the indent item's unit when
            // the client doesn't send one (legacy / single-currency case).
            unit: (String(a.unit ?? '').trim() || (unitByItem.get(a.indentItemId) as string | undefined)) || null,
            notes: a.notes || null,
            // Vendor's product page for this row. The UI has always collected
            // it and rendered it as a clickable arrow; nothing carried it to
            // the database, so the save was rejected outright.
            url: a.url?.trim() || null,
          },
        });
        rows.push(alloc);
      }

      // Recompute QuotationItem totals + quotation.grandTotal (pre-GST) +
      // indent.grandTotal (GST-inclusive) + stale-approval reset from the
      // committed rows. Shared with the admin selectVendors path.
      const { grandTotal: indentGrandTotal } = await this.resyncQuotationTotalsTx(tx, indentId, quotation.id, { id: currentUser.id, name: currentUser.name });
      return { rows, grandTotal: indentGrandTotal };
    });

    // grandTotal returned to the client is the GST-INCLUSIVE indent total
    // (currency-aware roll, INR-normalised when vendor rows span currencies).
    return { count: result.rows.length, allocations: result.rows, grandTotal: result.grandTotal };
  }

  /**
   * Recompute every firm-price rollup from the quotation's COMMITTED vendor
   * allocations (isAlternative=false) and mirror them out — shared by
   * saveAllocations (procurement edits the split) and selectVendors (admin picks
   * the split at approval) so both produce an identical, coherent firm price:
   *   - each QuotationItem.unitAmount/total ← its committed vendor rows
   *     (invariant: QuotationItem.total === Σ committed VendorAllocation.total)
   *   - IndentItem.currency ← the line's rolled currency
   *   - quotation.grandTotal (PRE-GST) ← Σ QuotationItem.total (coherence check)
   *   - indent.grandTotal (GST-INCLUSIVE) ← per-vendor GST on committed rows
   *   - stale tech/CEO approval reset when the inclusive total moved
   * Returns the GST-inclusive indent grandTotal.
   */
  private async resyncQuotationTotalsTx(tx: any, indentId: string, quotationId: string, actor?: { id: string; name: string }): Promise<{ grandTotal: number }> {
    const committed = await tx.vendorAllocation.findMany({
      where: { quotationId, isAlternative: false },
      select: { indentItemId: true, allocatedQty: true, total: true, currency: true, vendorName: true, gstPercentage: true, shippingCost: true },
    });
    // Per-item rollup → QuotationItem unitAmount/total + IndentItem currency.
    const itemRollup = new Map<string, { qty: number; lines: { total: number; currency: string }[] }>();
    for (const a of committed) {
      const r = itemRollup.get(a.indentItemId) || { qty: 0, lines: [] };
      r.qty += Number(a.allocatedQty);
      r.lines.push({ total: Number(a.total ?? 0), currency: a.currency || 'INR' });
      itemRollup.set(a.indentItemId, r);
    }
    for (const [itemId, { qty, lines }] of itemRollup) {
      if (qty <= 0) continue;
      const r = rollupTotals(lines);
      await tx.quotationItem.update({
        where: { quotationId_indentItemId: { quotationId, indentItemId: itemId } },
        data: { unitAmount: r.grandTotal / qty, total: r.grandTotal },
      });
      await tx.indentItem.update({ where: { id: itemId }, data: { currency: r.currency } });
    }
    // quotation.grandTotal stays PRE-GST (Σ QuotationItem.total) for the finalize
    // coherence check; GST rides only on indent.grandTotal + VendorOrder.amount.
    const linesAfter = await tx.quotationItem.findMany({
      where: { quotationId },
      select: { total: true, indentItem: { select: { currency: true } } },
    });
    const roll = rollupTotals(linesAfter.map((i: any) => ({ total: i.total, currency: i.indentItem?.currency })));
    await tx.quotation.update({ where: { id: quotationId }, data: { grandTotal: roll.grandTotal } });
    // indent.grandTotal = GST-inclusive roll of committed rows (== Σ VendorOrder.amount).
    const gstRoll = rollupWithVendorGst(
      committed.map((a: any) => ({ vendorName: a.vendorName, total: a.total, currency: a.currency, gstPercentage: a.gstPercentage, shippingCost: a.shippingCost })),
    );
    const parent = await tx.indent.findUnique({
      where: { id: indentId },
      select: { techApprovedAtAmount: true, techApprovalStatus: true, ceoApprovedAtAmount: true, ceoApprovalStatus: true },
    });
    const techStale = parent?.techApprovalStatus === 'APPROVED' && parent?.techApprovedAtAmount != null &&
      Number(parent.techApprovedAtAmount).toFixed(2) !== gstRoll.grandTotal.toFixed(2);
    const ceoStale = parent?.ceoApprovalStatus === 'APPROVED' &&
      (parent?.ceoApprovedAtAmount == null || Number(parent.ceoApprovedAtAmount).toFixed(2) !== gstRoll.grandTotal.toFixed(2));
    await tx.indent.update({
      where: { id: indentId },
      data: {
        grandTotal: gstRoll.grandTotal,
        currency: gstRoll.currency,
        ...(techStale ? { techApprovalStatus: 'PENDING', techApprovedById: null, techApprovedAt: null, techApprovedAtAmount: null } : {}),
        ...(ceoStale ? { ceoApprovalStatus: 'PENDING', ceoApprovedById: null, ceoApprovedAt: null, ceoApprovedAtAmount: null } : {}),
      },
    });
    // Re-pricing just invalidated a sign-off — the approvers need to know, or
    // the indent waits on a re-approval nobody is aware of. Routed through
    // QuotationService because that's where NotificationsService is injected.
    // An indent raised by its own approver re-signs at the new price.
    const resigned = (techStale || ceoStale) ? await reapplyRaiserApproval(tx, indentId) : NO_RAISER_APPROVAL;
    await this.quotationService.notifyApprovalsInvalidated(tx, indentId, {
      techStale: !!techStale && !resigned.tech,
      ceoStale: !!ceoStale && !resigned.ceo,
      newTotal: gstRoll.grandTotal,
      currency: gstRoll.currency,
      actorId: actor?.id,
      actorName: actor?.name,
    });
    return { grandTotal: gstRoll.grandTotal };
  }

  /**
   * Admin vendor selection at approval. For each item the admin sends the final
   * split across that item's quoted options (allocationId → qty). Chosen rows
   * become committed at the given qty; every other allocation for that item
   * (unchosen options AND alternatives) is discarded but RETAINED. Then all
   * firm-price rollups are recomputed from the surviving committed rows. Callable
   * by an approver (SUPER_ADMIN, or ADMIN of the indent's department) while the
   * indent is still pre-payment.
   */
  async selectVendors(
    currentUser: AuthenticatedUser,
    indentId: string,
    selections: { indentItemId: string; qty?: number; picks: { allocationId: string; qty: number }[] }[],
  ) {
    const indent = await this.prisma.indent.findUnique({ where: { id: indentId }, include: { items: true } });
    if (!indent) throw new NotFoundException('Indent not found');
    if (!['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS'].includes(indent.status)) {
      throw new BadRequestException(`Cannot select vendors — indent ${indent.serialNo} is in ${indent.status.replace(/_/g, ' ').toLowerCase()} status.`);
    }
    // Approver scope: SUPER_ADMIN (CEO lane) or an ADMIN of the indent's dept.
    if (currentUser.role !== 'SUPER_ADMIN') {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (currentUser.role !== 'ADMIN' || !adminDeptIds.includes(indent.departmentId)) {
        throw new ForbiddenException('Only the reviewing admin (or a super-admin) can select vendors for this indent.');
      }
    }
    const quotation = await this.prisma.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      orderBy: { version: 'desc' },
      select: { id: true, items: { select: { indentItemId: true, qty: true } } },
    });
    if (!quotation) throw new BadRequestException('No active quotation to select vendors on.');
    const qtyByItem = new Map(quotation.items.map((qi: any) => [qi.indentItemId, Number(qi.qty)]));

    const result = await this.prisma.$transaction(async (tx) => {
      for (const sel of selections) {
        const currentLineQty = qtyByItem.get(sel.indentItemId) as number | undefined;
        if (currentLineQty == null) throw new BadRequestException(`Quotation has no line for item ${sel.indentItemId}`);
        // The approver may adjust the line qty at approval. When a new qty is
        // sent, update both the QuotationItem and the IndentItem (the working
        // qty; originalQty stays as the requester's ask) and validate the split
        // against it. Otherwise keep the current line qty.
        const lineQty = (sel.qty != null && Number.isFinite(Number(sel.qty))) ? Number(sel.qty) : currentLineQty;
        if (lineQty <= 0 || lineQty > 100_000) {
          throw new BadRequestException(`Quantity must be more than 0 and at most 1,00,000 for item ${sel.indentItemId}.`);
        }
        if (sel.qty != null && lineQty !== currentLineQty) {
          await tx.quotationItem.update({
            where: { quotationId_indentItemId: { quotationId: quotation.id, indentItemId: sel.indentItemId } },
            data: { qty: lineQty },
          });
          await tx.indentItem.update({ where: { id: sel.indentItemId }, data: { qty: lineQty } });
        }
        const picks = (sel.picks || []).filter(p => Number(p.qty) > 0);
        if (picks.length === 0) throw new BadRequestException('Select at least one vendor per item.');
        const sum = picks.reduce((s, p) => s + Number(p.qty), 0);
        if (Math.abs(sum - lineQty) > 0.001) {
          throw new BadRequestException(`Item split must sum to the line quantity (${lineQty}). Got ${sum}.`);
        }
        // All rows for this item on the active quotation.
        const rows = await tx.vendorAllocation.findMany({
          where: { quotationId: quotation.id, indentItemId: sel.indentItemId },
          select: { id: true, unitPrice: true },
        });
        const pickIds = new Set(picks.map(p => p.allocationId));
        const rowById = new Map(rows.map((r: any) => [r.id, r]));
        for (const p of picks) {
          const row: any = rowById.get(p.allocationId);
          if (!row) throw new BadRequestException(`Allocation ${p.allocationId} is not an option for item ${sel.indentItemId}.`);
          // Chosen → committed. Also clear any prior discard, so a re-kept row
          // (admin discarded then changed their mind) comes back cleanly.
          await tx.vendorAllocation.update({
            where: { id: p.allocationId },
            data: { allocatedQty: Number(p.qty), total: lineTotalDec(p.qty, row.unitPrice ?? 0), isAlternative: false, isDiscarded: false },
          });
        }
        // Non-chosen rows are DISCARDED but RETAINED — marked (isAlternative=true
        // so every committed-only filter excludes them, isDiscarded=true so the
        // approval gate ignores them and they can be un-discarded before sign-off)
        // rather than deleted. They're hard-deleted only when the indent is
        // approved (see indent-approval.techApprove), so an accidental Save is
        // fully recoverable up to that point.
        const toDiscard = rows.filter((r: any) => !pickIds.has(r.id)).map((r: any) => r.id);
        if (toDiscard.length > 0) {
          await tx.vendorAllocation.updateMany({
            where: { id: { in: toDiscard } },
            data: { isAlternative: true, isDiscarded: true },
          });
        }
      }
      return this.resyncQuotationTotalsTx(tx, indentId, quotation.id, { id: currentUser.id, name: currentUser.name });
    });
    return { grandTotal: result.grandTotal };
  }

  /**
   * Get all OPERATIONAL allocations for an indent, grouped by vendor.
   *
   * Scopes to the active quotation (DRAFT or SUBMITTED) so rejected-quotation
   * rows — which we keep for audit history — don't leak into the vendor
   * panel. Without this filter, procurement would see ghost rows from
   * previously-rejected quotes, and saves would silently leave them behind
   * (saveAllocations only delete-recreates rows tied to the active
   * quotation). The over-allocation phantom on IND-001 was a direct
   * symptom of the un-filtered read.
   *
   * Falls back to `indentId` only for legacy indents that have no
   * Quotation row (data from before the Quotation model existed).
   */
  async getAllocations(indentId: string) {
    const activeQuotation = await this.prisma.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      orderBy: { version: 'desc' },
      select: { id: true },
    });
    const allocations = await this.prisma.vendorAllocation.findMany({
      where: activeQuotation
        ? { quotationId: activeQuotation.id }
        : { indentId },
      include: { indentItem: true },
      orderBy: { vendorName: 'asc' },
    });

    // Group by vendor
    const byVendor: Record<string, any> = {};
    for (const a of allocations) {
      if (!byVendor[a.vendorName]) {
        byVendor[a.vendorName] = { vendorName: a.vendorName, vendorContact: a.vendorContact, items: [], total: 0 };
      }
      byVendor[a.vendorName].items.push(a);
      byVendor[a.vendorName].total += a.total || 0;
    }

    return { allocations, byVendor: Object.values(byVendor) };
  }
}

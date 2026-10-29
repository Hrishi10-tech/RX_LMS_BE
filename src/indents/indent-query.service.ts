import { normaliseSerialSearch } from '../common/utils/serial-search.util';
import { toInr } from '../common/config/thresholds';
import { resolveTechApprovalGate } from './tech-approval-gate.util';
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, PrismaClient, IndentStatus, UserRole, CustomsDutyStatus, RefundStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { buildDepartmentScope, getAdminDepartmentIds, narrowDepartmentFilter } from '../common/utils/department-scope.util';
import { managerScopeUserWhere } from '../common/utils/manager-scope.util';

@Injectable()
export class IndentQueryService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Retrieves indents scoped to the caller.
   * - SUPER_ADMIN / PROCUREMENT / FINANCE / INVENTORY / LAB: see all
   * - ADMIN: only their administered departments
   * - USER / MANAGER: only their own department, OR explicitly opt into
   *   createdByMe / teamScope.
   *
   * Two scope filters (mutually exclusive in practice — the UI sends
   * one at a time depending on which page is rendering):
   *
   *   `createdByMe` — Approvals page lens. Narrow to indents the caller
   *                   created OR is an RP on. This is the user/manager's
   *                   PERSONAL queue. Other people's indents stay
   *                   invisible here even if they share a dept — a
   *                   manager has no business seeing a coworker's
   *                   procurement detail.
   *
   *   `teamScope`   — Manager's Team Approvals page lens. Indents created
   *                   by the people the caller manages (managerScopeUserWhere:
   *                   reports + their department). For oversight only —
   *                   separate from the manager's own personal queue above.
   */
  /**
   * Associate Finance reads only the indents Finance has assigned to it.
   *
   * The role had org-wide READ on indents — granted for "audit visibility"
   * long before payment delegation existed. With delegation in place that is
   * wider than the job: a role that can only ACT on assigned payments has no
   * reason to read every other indent's amounts, timeline and receipts.
   *
   * ONE helper rather than an edit to each role list, because there were FIVE
   * separate `GLOBAL_ROLES` arrays naming ASSOCIATE_FINANCE (list scope,
   * findOne, the per-indent gate, timeline, audit) plus the department scope.
   * Patching them individually is how a back door survives the next new route.
   *
   * Trade-off worth stating plainly: an AF with nothing assigned sees an empty
   * Payments page and zeroed tiles. That is the intended reading of "only what
   * Finance sends", not a defect.
   */
  private isAssociateFinance(currentUser: AuthenticatedUser): boolean {
    return currentUser.role === UserRole.ASSOCIATE_FINANCE;
  }

  /**
   * Money fields an Associate Finance user may not see on somebody else's
   * indent. Quantities, units, names, dates and statuses are left alone: the
   * point is that it can tell an indent exists and where it has got to,
   * without reading what anyone else is spending.
   *
   * Applied on the way OUT rather than in the query, because "null this column
   * only on rows not assigned to me" isn't something a Prisma select can
   * express. Every list and single-indent read for this role goes through it,
   * so a new money field on Indent needs adding to `INDENT` below — hence the
   * explicit lists rather than a clever heuristic.
   */
  private static readonly REDACT = {
    INDENT: ['grandTotal', 'techApprovedAtAmount', 'ceoApprovedAtAmount',
             'refundExpectedAmount', 'refundReceivedAmount'] as const,
    // Quantities stay — only prices go.
    ITEM: ['unitAmount', 'originalUnitAmount', 'total'] as const,
    QUOTATION: ['grandTotal'] as const,
    VENDOR_ORDER: ['amount', 'gstPercentage', 'gstAmount', 'shippingAmount',
                   'refundExpectedAmount', 'refundReceivedAmount'] as const,
    ALLOCATION: ['unitPrice', 'total', 'gstPercentage', 'shippingCost'] as const,
    CUSTOMS: ['amount'] as const,
  };

  /**
   * Blank the money on indents this Associate Finance user was not assigned.
   *
   * A no-op for every other role. `redacted: true` is stamped on the row so
   * the UI can render "—" with a tooltip rather than a misleading zero.
   */
  private redactMoneyForAssociateFinance<T extends Record<string, any>>(
    currentUser: AuthenticatedUser,
    rows: T[],
  ): T[] {
    if (!this.isAssociateFinance(currentUser)) return rows;
    const R = IndentQueryService.REDACT;
    const blank = (obj: any, keys: readonly string[]) => {
      if (!obj) return;
      for (const k of keys) if (k in obj) obj[k] = null;
    };
    for (const row of rows as any[]) {
      if (row?.paymentAssigneeId === currentUser.id) continue; // theirs to pay
      if (row?.createdById === currentUser.id) continue;       // theirs — they priced it
      blank(row, R.INDENT);
      (row?.items ?? []).forEach((i: any) => blank(i, R.ITEM));
      (row?.quotations ?? []).forEach((q: any) => {
        blank(q, R.QUOTATION);
        (q?.vendorAllocations ?? []).forEach((a: any) => blank(a, R.ALLOCATION));
      });
      (row?.vendorOrders ?? []).forEach((v: any) => blank(v, R.VENDOR_ORDER));
      (row?.vendorAllocations ?? []).forEach((a: any) => blank(a, R.ALLOCATION));
      (row?.customsDutyPayments ?? []).forEach((c: any) => blank(c, R.CUSTOMS));
      row.amountsRedacted = true;
    }
    return rows;
  }

  /**
   * What an AF may SEE: payments assigned to them, plus indents they raised or
   * are responsible for themselves. AF can raise indents, and with the
   * assignment-only scope its own indent vanished from "My indents" the moment
   * it was submitted and 404'd when opened. Totals and payment queues keep the
   * narrower associateFinanceScope — this is for lists and by-id reads only.
   */
  private associateFinanceVisibility(currentUser: AuthenticatedUser): Record<string, any> {
    if (!this.isAssociateFinance(currentUser)) return {};
    return {
      OR: [
        { paymentAssigneeId: currentUser.id },
        { createdById: currentUser.id },
        { responsiblePersons: { some: { userId: currentUser.id } } },
      ],
    };
  }

  /** `where` fragment narrowing any indent query to an AF's own assignments. */
  private associateFinanceScope(currentUser: AuthenticatedUser): { paymentAssigneeId?: string } {
    return this.isAssociateFinance(currentUser) ? { paymentAssigneeId: currentUser.id } : {};
  }

  async findAll(
    currentUser: AuthenticatedUser,
    filters: { status?: IndentStatus; excludeStatus?: string; departmentId?: string; createdByMe?: boolean; teamScope?: boolean; search?: string; includeDeleted?: boolean; bomOnly?: boolean; regularOnly?: boolean; refundsOnly?: boolean; paymentAssignedToMe?: boolean; take?: number; skip?: number; orderBy?: 'priority'; view?: 'ledger' },
  ) {
    const where: any = {
      ...buildDepartmentScope(currentUser, {
        // ASSOCIATE_FINANCE added for parity with FINANCE — it can now raise
        // indents under any department, so its own must not be dept-filtered
        // out of the createdByMe "My Indents" bucket.
        globalRoles: [UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB, UserRole.ASSOCIATE_FINANCE],
      }),
    };
    // `status` accepts a single value OR a comma-separated list (e.g.
    // `PENDING,APPROVED,IN_TRANSIT`). The list form lets tab-split pages
    // paginate a multi-status bucket server-side. Single value behaves
    // exactly as before. `excludeStatus` is the inverse (comma list →
    // notIn) — used by the Finance "all other indents" bucket to page
    // everything that ISN'T awaiting payment. status wins if both arrive.
    if (filters.status) {
      const raw = String(filters.status);
      where.status = raw.includes(',')
        ? { in: raw.split(',').map((x) => x.trim()).filter(Boolean) }
        : raw;
    } else if (filters.excludeStatus) {
      const raw = String(filters.excludeStatus);
      where.status = { notIn: raw.split(',').map((x) => x.trim()).filter(Boolean) };
    }
    narrowDepartmentFilter(where, filters.departmentId);
    // BOM lens — restrict by provenance. BOM-spawned indents carry a non-null
    // bomListId; hand-raised ones have null. A top-level scalar condition, so it
    // ANDs with scope/status/search/createdByMe and survives the includeDeleted
    // rebuild below (which only touches status/deletedAt/AND). Mutually exclusive
    // in the UI; bomOnly wins if both flags ever arrive together.
    if (filters.bomOnly) where.bomListId = { not: null };
    else if (filters.regularOnly) where.bomListId = null;
    // Refunds queue — every indent carrying a tracked refund (refundStatus
    // other than NONE), regardless of lifecycle status. The dedicated Refunds
    // page uses this so a months-old cancelled-with-refund (or re-ordered)
    // indent doesn't get paginated out of view behind the live indent list.
    // Top-level scalar → ANDs with scope and survives the includeDeleted
    // rebuild below (which only touches `status`).
    if (filters.refundsOnly) where.refundStatus = { not: 'NONE' };
    // The Associate Finance payment queue: "what has Finance handed me".
    // Deliberately keyed off the CALLER rather than an id in the query string,
    // so it can't be used to read another AF's workload.
    if (filters.paymentAssignedToMe) where.paymentAssigneeId = currentUser.id;

    // Master control stays with Finance: an Associate Finance sees an indent
    // ONLY once Finance has sent it to them. Not a row, not a serial, not a
    // count — nothing, on any list.
    //
    // This used to be a middle position: the payment queue was assigned-only,
    // but every other list showed all the rows with the amounts blanked, on
    // the reasoning that knowing an indent EXISTS is harmless. The business
    // rule is simpler than that, and it is the one the owner states: either a
    // payment is sent to an associate, in which case they can see it and pay
    // it, or it is not, in which case they see nothing and can do nothing.
    // There is no third state where they can see the work but not touch it.
    //
    // Applied to EVERY list rather than just the AWAITING_PAYMENT one, because
    // a rule that holds on one screen and not the next is not a rule — it is
    // the shape of a leak. Money redaction stays as defence-in-depth
    // underneath (see redactMoneyForAssociateFinance): if a row ever reaches
    // an AF through a path this scope misses, its amounts are still blank.
    if (this.isAssociateFinance(currentUser)) {
      // Into AND, not merged: `where` may already carry an OR of its own.
      where.AND = [...(where.AND ?? []), this.associateFinanceVisibility(currentUser)];
    }
    // Case-insensitive search across indent serial, requester name, and line
    // item names. Goes into `where.AND` so it composes with the createdByMe
    // OR-clause below instead of overwriting it.
    const s = filters.search?.trim();
    if (s) {
      where.AND = [
        ...(where.AND ?? []),
        { OR: [
          { serialNo: { contains: s, mode: 'insensitive' } },
          { serialNo: { contains: normaliseSerialSearch(s), mode: 'insensitive' } },
          { createdBy: { name: { contains: s, mode: 'insensitive' } } },
          { items: { some: { name: { contains: s, mode: 'insensitive' } } } },
          // Department, project and vendor are columns (and filters) on the
          // Finance, Indents and History pages; searching "Hardware" or a
          // project name used to find nothing.
          { department: { name: { contains: s, mode: 'insensitive' } } },
          { project: { name: { contains: s, mode: 'insensitive' } } },
          { vendorName: { contains: s, mode: 'insensitive' } },
          { vendorAllocations: { some: { vendorName: { contains: s, mode: 'insensitive' } } } },
        ] },
      ];
    }
    if (filters.createdByMe) {
      where.OR = [
        { createdById: currentUser.id },
        { responsiblePersons: { some: { userId: currentUser.id } } },
      ];
    }
    if (filters.teamScope) {
      // Manager's Team Approvals queue: their reports plus everyone in their
      // department and the ones under it — the same people the approve path
      // lets them sign for. Direct reports alone hid every indent from a
      // manager with no explicit links, while MANAGER_REQUIRED departments
      // waited on that manager's signature.
      where.createdBy = await managerScopeUserWhere(this.prisma, currentUser);
    }

    // History views opt in via `includeDeleted` to surface soft-deleted
    // (user-withdrawn) indents, marked. A withdrawn indent keeps its
    // pre-deletion status (PENDING/APPROVED), so it matches no terminal
    // history bucket on status alone — OR the normal status bucket (live rows
    // only) with "any deleted indent in the same scope". Assigning `deletedAt`
    // on the top-level where suppresses the global soft-delete middleware's
    // `deletedAt: null` injection so the deleted branch can return rows. The
    // two branches are mutually exclusive (null vs not-null) → no double-count.
    if (filters.includeDeleted) {
      const statusPart = where.status !== undefined ? { status: where.status } : {};
      delete where.status;
      where.deletedAt = undefined;
      where.AND = [
        ...(where.AND ?? []),
        { OR: [{ ...statusPart, deletedAt: null }, { deletedAt: { not: null } }] },
      ];
    }

    // Default page size + hard cap. Without the cap, clients can request
    // tens of thousands of rows and DOS the box. Default is generous because
    // several pages filter/group client-side; the cap prevents abuse.
    const take = Math.min(filters.take || 200, 500);
    const skip = filters.skip || 0;

    // Use select shapes instead of `include: true` to avoid pulling every
    // column on related models. Project/Department especially have address
    // fields, audit timestamps etc. that the indent list never displays.
    // `view=ledger` — the super-admin Finances ledger. That page is a pure
    // money view: it flattens each indent into its payment / customs-duty /
    // refund events and renders ten at a time, and clicking a row opens the
    // status timeline. It reads none of the line items, quotations or vendor
    // orders that dominate the default payload — on a 20-row page those three
    // relations alone were 73% of the bytes, and the page pulls EVERY indent
    // (it needs org-wide totals), so the waste scales with the table.
    //
    // This projection is the exact set that page and its timeline modal read,
    // and nothing else. Same row shape as the full view, so the flattening and
    // the tiles are untouched — only the unread relations are gone.
    const ledgerSelect: Prisma.IndentSelect = {
      // Scalars the ledger rows + the timeline modal actually render. An
      // `include` would still ship all ~60 columns of Indent; a `select` is
      // the only way to leave the customs/approval/rejection prose behind.
      id: true, serialNo: true, status: true, currency: true, grandTotal: true,
      paidAt: true, paymentTransactionId: true, paymentReceiptPath: true,
      refundStatus: true, refundReceivedDate: true, refundUpdatedAt: true,
      refundReceivedAmount: true, refundExpectedAmount: true,
      refundTransactionId: true, refundReceiptPath: true,
      currentHolder: true, holderSince: true,
      expectedDeliveryDate: true, expectedDeliveryHasTime: true,
      department: { select: { id: true, name: true } },
      createdBy: { select: { name: true } },
      paidBy: { select: { name: true } },
      bomList: { select: { id: true, serialNo: true, name: true } },
      customsDutyPayments: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true, kind: true, amount: true, currency: true, status: true,
          transactionId: true, receiptPath: true, paidAt: true, createdAt: true,
          paidBy: { select: { id: true, name: true } },
        },
      },
      // The timeline modal groups these by vendor to answer "where is it?".
      // Five fields; the money and quotation columns are not read here.
      vendorAllocations: {
        where: { quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } } },
        select: {
          vendorName: true, shipmentStage: true, actualDeliveryDate: true,
          expectedDeliveryDate: true, expectedDeliveryHasTime: true,
        },
      },
    };

    const [items, total] = await Promise.all([
      this.prisma.indent.findMany({
        where,
        ...((filters.view === 'ledger' ? { select: ledgerSelect } : { include: {
          // `indentApprovalMode` rides along because the approvals tables read
          // it per row to tell "waiting on the manager" apart from "a manager
          // is one of two ways in" — without it an OR department's indents
          // render as if they owed somebody a signature.
          department: { select: { id: true, name: true, indentApprovalMode: true } },
          project: { select: { id: true, name: true } },
          // `items` projected (not `items: true`): every line-item consumer
          // reads the domain fields below; the redundant `indentId` back-FK and
          // the per-row createdAt/updatedAt audit stamps are read by none — dropped.
          items: {
            select: {
              id: true, name: true, description: true, partNumber: true,
              qty: true, originalQty: true, assignedToUserQty: true, unit: true,
              unitAmount: true, originalUnitAmount: true, currency: true, url: true,
              purpose: true, total: true, category: true, inventoryItemId: true,
              // `attachmentMime` only, never `attachmentPath`: a non-null mime
              // is all the UI needs to know a photo exists, and the path is a
              // server filesystem location that has no business on the wire.
              // The bytes come from the auth-gated attachment endpoint.
              attachmentMime: true,
            },
          },
          // Include `role` on approver/creator joins so the super-admin
          // team-approvals audit can render role badges + group its
          // "decisions by approver role" tile across indents + requests.
          createdBy: { select: { name: true, email: true, role: true } },
          // So the payments table can show who a payment is assigned to
          // without a second round trip per row.
          paymentAssignee: { select: { id: true, name: true } },
          approvedBy: { select: { name: true, email: true, role: true } },
          managerApprovedBy: { select: { name: true, email: true, role: true } },
          managerApprovalBypassedBy: { select: { name: true, email: true, role: true } },
          techApprovedBy: { select: { name: true, email: true, role: true } },
          ceoApprovedBy: { select: { name: true, email: true, role: true } },
          paidBy: { select: { name: true, email: true, role: true } },
          responsiblePersons: { select: { userId: true, user: { select: { name: true } } } },
          // Customs-duty rows (international indents) — the Finance "Customs
          // duty" queue + the procurement customs panel read these.
          customsDutyPayments: {
            orderBy: { createdAt: 'asc' },
            select: { id: true, kind: true, amount: true, currency: true, status: true, transactionId: true, receiptPath: true, paidById: true, paidBy: { select: { id: true, name: true, role: true } }, paidAt: true, notes: true, createdAt: true },
          },
          // Operational allocations only — filter to active (DRAFT/SUBMITTED)
          // quotations so the frontend modal doesn't see ghost rows from
          // rejected/superseded quotation history. Allocations are kept
          // in the DB across rejections for audit purposes; this filter
          // is the operational view.
          vendorAllocations: {
            where: { quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } } },
            select: { id: true, vendorName: true, vendorContact: true, indentItemId: true, allocatedQty: true, unitPrice: true, total: true, gstPercentage: true, shippingCost: true, isAlternative: true, isDiscarded: true, quotedEtaDate: true, quotedEtaHasTime: true, currency: true, quotationId: true, vendorOrderId: true, shipmentStage: true, expectedDeliveryDate: true, expectedDeliveryHasTime: true, actualDeliveryDate: true, receivedQty: true },
          },
          // Per-vendor orders (one website checkout each) — payment / order /
          // tracking / refund + the per-row lifecycle status the BOM table shows.
          vendorOrders: {
            orderBy: { createdAt: 'asc' },
            select: { id: true, vendorName: true, vendorContact: true, amount: true, gstPercentage: true, gstAmount: true, shippingAmount: true, currency: true, status: true, orderedAt: true, orderedBy: { select: { id: true, name: true } }, expectedDeliveryDate: true, expectedDeliveryHasTime: true, trackingNotes: true, actualDeliveryDate: true, paymentMethod: true, paymentMethodNotes: true, paymentTransactionId: true, paymentReceiptPath: true, paidAt: true, paidBy: { select: { id: true, name: true } }, refundStatus: true, refundExpectedAmount: true, refundReceivedAmount: true, refundExpectedDate: true, refundReceivedDate: true, refundTransactionId: true, refundReceiptPath: true, refundNotes: true, refundUpdatedAt: true },
          },
          // Active quotation (DRAFT or SUBMITTED) — the procurement-editable
          // working copy. Frontend renders these items in the editable table;
          // the parent indent.items stay frozen as the original request.
          // Latest quotation in any status — DRAFT/SUBMITTED (active),
          // REJECTED (sent back, kept for context in the approval review modal),
          // APPROVED/SUPERSEDED (historical). The modal differentiates by
          // status pill; without this the rejected/approved quote vanished
          // from view and the modal lost all context.
          quotations: {
            orderBy: { version: 'desc' },
            take: 1,
            // Lean projection: the modal reads only these 5 fields off each
            // quote line; createdAt/updatedAt/quotationId are never rendered.
            include: { items: { select: { id: true, indentItemId: true, qty: true, unitAmount: true, total: true } } },
          },
          backorderForRequests: { select: { id: true, serialNo: true, createdBy: { select: { name: true } } } },
          // BOM back-ref — used by the "from BOM-XXX" chip on the I/P
          // Requests page (a chip on the indent row that opens the source
          // list). Null on hand-raised indents.
          bomList: { select: { id: true, serialNo: true, name: true } },
        } }) as Prisma.IndentFindManyArgs),
        // Procurement's active queue floats emergencies to the top, then
        // newest-first. `orderBy: 'priority'` reproduces that ordering at the
        // DB layer so it survives server-side pagination (a stale emergency
        // would otherwise sink to a later page). All other callers keep the
        // plain newest-first order.
        orderBy: filters.orderBy === 'priority'
          ? [{ emergency: 'desc' }, { createdAt: 'desc' }]
          : { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.indent.count({ where }),
    ]);

    if (filters.view !== 'ledger') await this.annotateTechGate(items as any[]);
    // Blank the money on rows this AF wasn't assigned. No-op for every other
    // role.
    return { items: this.redactMoneyForAssociateFinance(currentUser, items as any[]), total };
  }

  /**
   * Finance page summary — replaces the page's old "fetch every indent, then
   * reduce in the browser" pattern. Returns just the two things the finance
   * tables can't derive from a single 10-row page:
   *   - aggregates: the 3 spend tiles (pipeline / committed / received),
   *     summed server-side across the WHOLE scoped set (not just one page).
   *   - pendingCustomsDuties: the customs-duty queue. Bounded (PENDING only),
   *     so it's a direct query rather than a paginated table.
   *
   * Scoped identically to findAll (same globalRoles) so the tiles + queue
   * always reflect exactly the indents this caller can page through — an
   * ADMIN/ASSOCIATE_FINANCE viewer sees dept-scoped numbers; FINANCE /
   * SUPER_ADMIN see org-wide.
   */
  async getFinanceSummary(currentUser: AuthenticatedUser) {
    // Associate Finance's tiles cover only what Finance assigned to it —
    // otherwise the numbers would describe spend it isn't allowed to look at
    // row by row, which is the same disclosure by a different route.
    const afScope = this.associateFinanceScope(currentUser);
    const scope = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB],
    });

    const [byStatus, pendingCustomsDuties] = await Promise.all([
      // Grouped by currency too: grandTotal is stored in each indent's own
      // currency, so summing across them added USD 3,000 to the tile as ₹3,000.
      this.prisma.indent.groupBy({
        by: ['status', 'currency'],
        where: { ...scope, ...afScope },
        _sum: { grandTotal: true },
      }),
      this.prisma.customsDutyPayment.findMany({
        where: { status: CustomsDutyStatus.PENDING, indent: { ...scope, ...afScope } },
        select: {
          id: true,
          kind: true,
          amount: true,
          currency: true,
          status: true,
          indent: { select: { id: true, serialNo: true, customsDutyAwb: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    // Same buckets the page used to compute client-side from the full list.
    // grandTotal is Decimal — coerce to a plain number so the tiles render.
    const PIPELINE: string[] = ['PENDING', 'QUOTATION_IN_PROGRESS', 'AWAITING_PAYMENT'];
    const COMMITTED: string[] = ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'PAYMENT_DONE'];
    let pipeline = 0;
    let committed = 0;
    let received = 0;
    for (const g of byStatus) {
      const amt = toInr(Number(g._sum.grandTotal ?? 0), g.currency);
      if (PIPELINE.includes(g.status)) pipeline += amt;
      if (COMMITTED.includes(g.status)) committed += amt;
      if (g.status === 'RECEIVED') received += amt;
    }

    return {
      aggregates: { pipeline, committed, received },
      pendingCustomsDuties,
    };
  }

  /**
   * The ADMIN's tech-lane dot: only indents their Approve button is live on.
   *
   * A Required department's indent stays tech-PENDING while it waits for the
   * manager, and the admin cannot touch it (resolveTechApprovalGate blocks
   * it). Counting it lit the dot for a row with a disabled button — on
   * production, 14 on Abdur's dot with 11 he could act on. Same function as
   * the list and the endpoint, so dot, button and server agree. Only the
   * admin reads this number; for anyone else it stays a plain count.
   */
  private async countTechActionable(currentUser: AuthenticatedUser, where: any): Promise<number> {
    if (currentUser.role !== UserRole.ADMIN) return this.prisma.indent.count({ where });
    const rows = await this.prisma.indent.findMany({
      where,
      select: {
        createdById: true, managerApprovalStatus: true, techApprovalStatus: true,
        managerApprovalSkipped: true, managerApprovalBypassedById: true,
        department: { select: { indentApprovalMode: true } },
      },
    });
    const covers = new Map<string, Promise<boolean>>();
    let n = 0;
    for (const r of rows) if ((await resolveTechApprovalGate(this.prisma, r, covers)).kind !== 'block') n++;
    return n;
  }

  /**
   * Sidebar badge counts — integers only. Replaces the old pattern where the
   * sidebar fetched the WHOLE scoped `/indents` list (up to 200 rows) just to
   * compute `.filter().length` badges on mount + window-focus + every 30s.
   *
   * Returns: { techPendingIndents, ceoPendingIndents, procurementQueue,
   *            financePayments, financeCustomsDuty, refundsPending }.
   * Both indent counts are ACTION-lane scoped, not raw "everything PENDING":
   *   `techPendingIndents` = PENDING + tech gate still open (ADMIN's sole lane);
   *   `ceoPendingIndents`  = tech-approved + CEO gate still open (SUPER_ADMIN's).
   * An indent stays status PENDING until BOTH gates clear, so a raw PENDING count
   * lit the ADMIN's badge for indents they'd already tech-approved (now waiting on
   * the CEO) — a red dot with nothing for them to do. Scoping each count to the
   * viewer's own gate makes the badge equal what they can actually act on. The
   * Approvals sidebar badge picks the right one per role (see DashboardLayout).
   *
   * Scoped identically to findAll (same globalRoles) so each badge equals the
   * count of rows the caller could actually page to. Each is a single indexed
   * `count()` — no row payload crosses the wire.
   */
  async getBadgeCounts(currentUser: AuthenticatedUser) {
    // Only the AF's own payments badge is scoped: it must match the queue it
    // can actually act on, or the dot never clears. The other badges are row
    // counts for other roles' queues — not money, and not rendered for this
    // role — so they are left as they were.
    const afScope = this.associateFinanceScope(currentUser);
    const scope = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB],
    });
    // Procurement's actionable queue — the statuses where procurement owns the
    // next step. Mirrors the PROCUREMENT_ACTIONABLE set the sidebar used to
    // compute client-side.
    const PROCUREMENT_ACTIONABLE: IndentStatus[] = [
      IndentStatus.APPROVED, IndentStatus.QUOTATION_IN_PROGRESS,
      IndentStatus.READY_FOR_PAYMENT, IndentStatus.PAYMENT_DONE,
    ];
    const [techPendingIndents, ceoPendingIndents, procurementQueue, financePayments, financeCustomsDuty, refundsPending] =
      await Promise.all([
        // ADMIN tech-lane queue ONLY — PENDING indents whose tech gate is still
        // open. This is the sole lane an ADMIN acts on, so it's what their
        // Approvals badge must reflect. A raw `status: PENDING` count also swept
        // in indents the ADMIN had already tech-approved (now parked at the CEO
        // gate, still PENDING overall) and lit the red dot with nothing to do.
        // The `status: PENDING` clause also excludes tech-PENDING indents that
        // bounced back to procurement for a re-quote — those show "Awaiting
        // re-quote" (no action) on the page, so they mustn't count either.
        this.countTechActionable(currentUser, { ...scope, ...afScope, status: IndentStatus.PENDING, techApprovalStatus: 'PENDING' }),
        // CEO-lane queue ONLY — tech-approved, still CEO-pending. This is
        // the sole lane a SUPER_ADMIN can act on, so it's what their Approvals
        // sidebar badge must reflect. A raw all-PENDING count would sweep in
        // indents stuck at TECH approval (an ADMIN's job) or below the threshold
        // — a dead end for the CEO that lit the red dot with nothing on their CEO
        // Approval tab (the same over-count `techPendingIndents` avoids for the
        // ADMIN, one gate earlier). The lifecycle
        // guarantees tech-approved + ceo-pending ⟹ above threshold (sub-threshold
        // indents auto-advance the moment tech approves), so the status flags
        // alone mirror the CEO Approval tab predicate exactly. NOTE: we do NOT
        // add a `grandTotal: { gte: THRESHOLD }` clause here — the threshold is
        // INR-denominated and grandTotal is stored in the indent's own currency,
        // so a raw SQL compare would drop legitimate non-INR indents (e.g. USD
        // 3,000 ≈ ₹2.5L). Currency-aware gating lives in checkAndAutoTransition.
        this.prisma.indent.count({ where: { ...scope, ...afScope, status: IndentStatus.PENDING, techApprovalStatus: 'APPROVED', ceoApprovalStatus: 'PENDING' } }),
        this.prisma.indent.count({ where: { ...scope, ...afScope, status: { in: PROCUREMENT_ACTIONABLE } } }),
        this.prisma.indent.count({ where: { ...scope, ...afScope, status: IndentStatus.AWAITING_PAYMENT } }),
        this.prisma.customsDutyPayment.count({ where: { status: CustomsDutyStatus.PENDING, indent: { ...scope, ...afScope } } }),
        this.prisma.indent.count({ where: { ...scope, ...afScope, status: IndentStatus.CANCELLED, refundStatus: { in: [RefundStatus.PENDING, RefundStatus.DISPUTED] } } }),
      ]);
    return { techPendingIndents, ceoPendingIndents, procurementQueue, financePayments, financeCustomsDuty, refundsPending };
  }

  /**
   * Fetch one indent by id with the same `include` shape findAll uses, so
   * callers that already render an indent row can hydrate the same view
   * without round-tripping through the list endpoint.
   *
   * Originally missing — the procurement quote modal's "refresh after save"
   * path needed it. Without this endpoint the modal would 404 and silently
   * keep showing stale (pre-save) values, which felt like "values changing
   * after I submit".
   *
   * Visibility mirrors findAll: global roles (PROCUREMENT/FINANCE/INVENTORY/
   * LAB) see everything; ADMIN limited to their departments; everyone else
   * limited to indents they created or are responsible for. We enforce by
   * fetching with the scope filter AS the where — a 404 from a hostile id
   * is indistinguishable from a 404 for a real-but-not-yours id, which is
   * the right security posture.
   */
  /**
   * Every quotation version for an indent, newest first — the procurement team's
   * record of every quote slip they worked on (v1, v2, … including rejected and
   * superseded ones). Lightweight summaries only (counts + committed vendors, no
   * full line payload) so a 200-line indent with several re-quotes stays cheap;
   * the printable per-version slip is fetched on download via the export route.
   * Visibility mirrors findOne exactly.
   */
  async listQuotationVersions(currentUser: AuthenticatedUser, id: string) {
    const baseScope = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB],
    });
    const GLOBAL_ROLES: UserRole[] = [
      UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE,
      // ASSOCIATE_FINANCE deliberately NOT here — narrowed to its own payment
      // assignments above rather than granted org-wide read.
      UserRole.INVENTORY, UserRole.LAB,
    ];
    const isGlobal = GLOBAL_ROLES.includes(currentUser.role as UserRole);
    // Associate Finance may read ONLY an indent assigned to it.
    //
    // This was `{ id }` — any indent, with the money redacted — back when the
    // lists worked that way. Under the rule the owner settled on (sent to you,
    // or invisible) a by-id read is the obvious way round a scoped list: the
    // ids are in the UI, and an unassigned indent answered 200 with its
    // serial, status, department, requester and line items intact. Narrowing
    // the query itself makes a miss a plain not-found, so an AF cannot probe
    // which ids exist by reading the difference between 403 and 404.
    const where: any = this.isAssociateFinance(currentUser)
      ? { id, ...this.associateFinanceVisibility(currentUser) }
      : isGlobal
        ? { id }
        : { id, OR: [baseScope, { createdById: currentUser.id }, { responsiblePersons: { some: { userId: currentUser.id } } }] };
    const indent = await this.prisma.indent.findFirst({ where, select: { id: true, currency: true } });
    if (!indent) throw new NotFoundException('Indent not found');

    const quotations = await this.prisma.quotation.findMany({
      where: { indentId: id },
      orderBy: { version: 'desc' },
      select: {
        id: true, version: true, status: true, grandTotal: true, notes: true,
        submittedAt: true, createdAt: true, updatedAt: true,
        submittedBy: { select: { name: true } },
        _count: { select: { items: true } },
        // Committed vendors only — options/discarded excluded from the count.
        vendorAllocations: {
          where: { isAlternative: false, isDiscarded: false },
          select: { vendorName: true },
        },
      },
    });
    return quotations.map((q) => {
      const vendors = Array.from(new Set(q.vendorAllocations.map((a) => a.vendorName).filter(Boolean)));
      return {
        id: q.id,
        version: q.version,
        status: q.status,
        grandTotal: q.grandTotal,
        currency: indent.currency,
        notes: q.notes,
        submittedAt: q.submittedAt,
        createdAt: q.createdAt,
        updatedAt: q.updatedAt,
        submittedByName: q.submittedBy?.name || null,
        itemCount: q._count.items,
        vendorCount: vendors.length,
        vendors,
      };
    });
  }

  /**
   * Stamp each indent with `techApproveBlockedReason`: the sentence the server
   * would refuse a tech approval with right now, or null if it would allow it.
   *
   * The admin's Approve button used to be enabled on an indent whose
   * department REQUIRES the manager to sign first — click it, and the server
   * answered with a red error saying to wait for the manager. The button now
   * reads this and is disabled with that sentence beside it instead.
   *
   * Computed by resolveTechApprovalGate, the same function the tech-approve
   * endpoint uses, so the button and the server cannot disagree.
   *
   * Only 'block' is stamped. An OPTIONAL department's 'confirm' stays a
   * clickable button with a warning dialog, by design — the admin is allowed
   * to go ahead there.
   *
   * Cheap: rows that cannot be blocked (not pending tech approval) are skipped
   * without a query, and the "does anyone manage this requester" lookup is
   * shared across the page.
   */
  private async annotateTechGate(indents: any[]) {
    const covers = new Map<string, Promise<boolean>>();
    await Promise.all(indents.map(async (i) => {
      i.techApproveBlockedReason = null;
      if (!i || i.status !== 'PENDING' || i.techApprovalStatus !== 'PENDING') return;
      const gate = await resolveTechApprovalGate(this.prisma, i, covers);
      if (gate.kind === 'block') i.techApproveBlockedReason = gate.message;
    }));
  }

  async findOne(currentUser: AuthenticatedUser, id: string) {
    const baseScope = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB],
    });

    // For non-global roles, also allow access to indents the user created or
    // is a responsible person on — even if it's in another department. This
    // matches the createdByMe branch in findAll without leaking out-of-scope
    // indents to other users.
    const GLOBAL_ROLES: UserRole[] = [
      UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE,
      // ASSOCIATE_FINANCE deliberately NOT here — narrowed to its own payment
      // assignments above rather than granted org-wide read.
      UserRole.INVENTORY, UserRole.LAB,
    ];
    const isGlobal = GLOBAL_ROLES.includes(currentUser.role as UserRole);
    // Associate Finance may read ONLY an indent assigned to it.
    //
    // This was `{ id }` — any indent, money redacted — from when the lists
    // worked that way. Under the rule the owner settled on (sent to you, or
    // invisible) a by-id read is the obvious way round a scoped list: the ids
    // are in the UI, and an unassigned indent answered 200 with its serial,
    // status, department, requester and line items intact.
    //
    // Narrowing the QUERY rather than adding a check means a miss is a plain
    // not-found, so an AF cannot map the register by probing ids and reading
    // which error comes back.
    const where: any = this.isAssociateFinance(currentUser)
      ? { id, ...this.associateFinanceVisibility(currentUser) }
      : isGlobal
      ? { id }
      : {
          id,
          OR: [
            baseScope,
            { createdById: currentUser.id },
            { responsiblePersons: { some: { userId: currentUser.id } } },
          ],
        };

    const indent = await this.prisma.indent.findFirst({
      where,
      include: {
        department: { select: { id: true, name: true, indentApprovalMode: true } },
        project: { select: { id: true, name: true } },
        // Same item projection as findAll (shape-coupled — see note there).
        items: {
          select: {
            id: true, name: true, description: true, partNumber: true,
            qty: true, originalQty: true, assignedToUserQty: true, unit: true,
            unitAmount: true, originalUnitAmount: true, currency: true, url: true,
            purpose: true, total: true, category: true, inventoryItemId: true,
              // `attachmentMime` only, never `attachmentPath`: a non-null mime
              // is all the UI needs to know a photo exists, and the path is a
              // server filesystem location that has no business on the wire.
              // The bytes come from the auth-gated attachment endpoint.
              attachmentMime: true,
          },
        },
        createdBy: { select: { name: true, email: true, role: true } },
        approvedBy: { select: { name: true, email: true, role: true } },
        managerApprovedBy: { select: { name: true, email: true, role: true } },
        managerApprovalBypassedBy: { select: { name: true, email: true, role: true } },
        techApprovedBy: { select: { name: true, email: true, role: true } },
        ceoApprovedBy: { select: { name: true, email: true, role: true } },
        paidBy: { select: { name: true, email: true, role: true } },
        responsiblePersons: { select: { userId: true, user: { select: { name: true } } } },
        customsDutyPayments: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, kind: true, amount: true, currency: true, status: true, transactionId: true, receiptPath: true, paidById: true, paidBy: { select: { id: true, name: true, role: true } }, paidAt: true, notes: true, createdAt: true },
        },
        // Same operational filter as findAll — hide rejected-quotation
        // orphans from the frontend so the modal sees only the active
        // vendor work.
        vendorAllocations: {
          where: { quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } } },
          select: { id: true, vendorName: true, vendorContact: true, indentItemId: true, allocatedQty: true, unitPrice: true, total: true, gstPercentage: true, shippingCost: true, isAlternative: true, isDiscarded: true, quotedEtaDate: true, quotedEtaHasTime: true, currency: true, quotationId: true, vendorOrderId: true, shipmentStage: true, expectedDeliveryDate: true, expectedDeliveryHasTime: true, actualDeliveryDate: true, receivedQty: true },
        },
        // Per-vendor orders (one website checkout each) — payment / order /
        // tracking / refund + the per-row lifecycle status the BOM table shows.
        vendorOrders: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, vendorName: true, vendorContact: true, amount: true, gstPercentage: true, gstAmount: true, shippingAmount: true, currency: true, status: true, orderedAt: true, orderedBy: { select: { id: true, name: true } }, expectedDeliveryDate: true, expectedDeliveryHasTime: true, trackingNotes: true, actualDeliveryDate: true, paymentMethod: true, paymentMethodNotes: true, paymentTransactionId: true, paymentReceiptPath: true, paidAt: true, paidBy: { select: { id: true, name: true } }, refundStatus: true, refundExpectedAmount: true, refundReceivedAmount: true, refundExpectedDate: true, refundReceivedDate: true, refundTransactionId: true, refundReceiptPath: true, refundNotes: true, refundUpdatedAt: true },
        },
        quotations: {
          orderBy: { version: 'desc' },
          take: 1,
          // Lean projection — see findAll above.
          include: { items: { select: { id: true, indentItemId: true, qty: true, unitAmount: true, total: true } } },
        },
        backorderForRequests: { select: { id: true, serialNo: true, createdBy: { select: { name: true } } } },
        bomList: { select: { id: true, serialNo: true, name: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    await this.annotateTechGate([indent as any]);
    return this.redactMoneyForAssociateFinance(currentUser, [indent])[0];
  }

  /**
   * Lightweight access check used by endpoints that only need to gate
   * a single side-effect on an indent (receipt download, attachment
   * fetch) without paying the cost of loading the full graph.
   *
   * Same rules as findAll / getTimeline:
   *   - Global roles (SA, PROCUREMENT, FINANCE, ASSOCIATE_FINANCE,
   *     INVENTORY, LAB) see all.
   *   - ADMIN limited to their adminDepartments.
   *   - USER/MANAGER limited to their own dept OR indents they created
   *     OR are RP on.
   *
   * ASSOCIATE_FINANCE is global here for READ only. It is the read-only
   * finance seat: it shadows FINANCE's org-wide visibility (spec: "sees
   * the same views but is read-only"), and it carries no department, so
   * the dept fallback below could never match — every indent 404'd, which
   * made the ASSOCIATE_FINANCE grants on the receipt routes dead code.
   * Write authority is unaffected: this method is only ever called from
   * GET handlers, and every money mutation is gated by its own @Roles
   * list (which omits ASSOCIATE_FINANCE) plus assertCanModifyIndent.
   *
   * Throws NotFoundException for both "doesn't exist" and "exists but
   * out of scope" so probing IDs leaks zero information.
   */
  async assertCanAccessIndent(currentUser: AuthenticatedUser, id: string): Promise<void> {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: {
        departmentId: true,
        createdById: true,
        paymentAssigneeId: true,
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // Associate Finance is authorised for an indent ONLY if this one was
    // assigned to it.
    //
    // The name said "owns" but the test was merely "is an Associate Finance",
    // so it short-circuited the guard for EVERY indent. That matched the old
    // middle-position rule (open anything, money blanked), and it is the hole
    // behind by-id, timeline and audit: the list hides those rows, and this
    // handed them straight back to anyone holding an id.
    //
    // Still checked HERE rather than falling through to the tests below,
    // because this role has no department and is not in GLOBAL_ROLES — every
    // one of those would be false and it would be refused even for work it
    // was genuinely sent.
    const afOwns =
      this.isAssociateFinance(currentUser) && indent.paymentAssigneeId === currentUser.id;

    const GLOBAL_ROLES: UserRole[] = [
      UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE,
      // ASSOCIATE_FINANCE deliberately NOT here — narrowed to its own payment
      // assignments above rather than granted org-wide read.
      UserRole.INVENTORY, UserRole.LAB,
    ];
    if (afOwns || GLOBAL_ROLES.includes(currentUser.role)) return;

    const isCreatorOrResponsible =
      indent.createdById === currentUser.id ||
      indent.responsiblePersons.some(rp => rp.userId === currentUser.id);
    const adminDeptIds = getAdminDepartmentIds(currentUser) ?? [];
    const inAdminScope = adminDeptIds.includes(indent.departmentId);
    const inOwnDept = currentUser.departmentId === indent.departmentId;

    if (!isCreatorOrResponsible && !inAdminScope && !inOwnDept) {
      // Match the not-found error shape so the caller can't distinguish
      // "no such id" from "exists but you can't see it."
      throw new NotFoundException('Indent not found');
    }
  }

  /**
   * Get timeline for an indent — scoped to the caller's department visibility.
   * Same rules as findAll: global roles see all; ADMIN limited to their depts;
   * USER/MANAGER limited to their own department + indents they created/are on.
   */
  async getTimeline(currentUser: AuthenticatedUser, id: string) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: {
        departmentId: true,
        createdById: true,
        paymentAssigneeId: true,
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // Associate Finance is authorised for an indent ONLY if this one was
    // assigned to it.
    //
    // The name said "owns" but the test was merely "is an Associate Finance",
    // so it short-circuited the guard for EVERY indent. That matched the old
    // middle-position rule (open anything, money blanked), and it is the hole
    // behind by-id, timeline and audit: the list hides those rows, and this
    // handed them straight back to anyone holding an id.
    //
    // Still checked HERE rather than falling through to the tests below,
    // because this role has no department and is not in GLOBAL_ROLES — every
    // one of those would be false and it would be refused even for work it
    // was genuinely sent.
    const afOwns =
      this.isAssociateFinance(currentUser) && indent.paymentAssigneeId === currentUser.id;

    const GLOBAL_ROLES: UserRole[] = [
      UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE,
      // ASSOCIATE_FINANCE deliberately NOT here — narrowed to its own payment
      // assignments above rather than granted org-wide read.
      UserRole.INVENTORY, UserRole.LAB,
    ];
    const isGlobal = GLOBAL_ROLES.includes(currentUser.role);
    const isCreatorOrResponsible =
      indent.createdById === currentUser.id ||
      indent.responsiblePersons.some(rp => rp.userId === currentUser.id);
    const adminDeptIds = getAdminDepartmentIds(currentUser) ?? [];
    const inAdminScope = adminDeptIds.includes(indent.departmentId);
    const inOwnDept = currentUser.departmentId === indent.departmentId;

    if (!afOwns && !isGlobal && !isCreatorOrResponsible && !inAdminScope && !inOwnDept) {
      // NotFound, not Forbidden — matching assertCanAccessIndent, whose comment
      // states the reason: "Throws NotFoundException for both 'doesn't exist'
      // and 'exists but out of scope' so probing IDs leaks zero information."
      // These two paths said 403 instead, which confirms the indent is real.
      // With the lists now scoped, an id plus a 403/404 difference is exactly
      // how someone would map the register they are not allowed to see.
      throw new NotFoundException('Indent not found');
    }

    return this.prisma.indentStatusLog.findMany({
      where: { indentId: id },
      orderBy: { createdAt: 'asc' },
      include: { changedBy: { select: { id: true, name: true, role: true } } },
    });
  }

  /**
   * Full audit trail — merges status transitions (IndentStatusLog) with
   * granular approval actions (ApprovalHistory: CREATED, TECH_APPROVED,
   * CEO_APPROVED, SENT_TO_FINANCE, PAYMENT_DONE, etc.) into one
   * chronological feed.
   *
   * Why a separate endpoint instead of folding into `getTimeline`: the
   * existing `/timeline` shape (status logs with toStatus + changedBy)
   * is consumed by IndentTrackModal, StandardIPRequestsPage, and the
   * older finance modal — changing it would force three coordinated
   * rewrites. The receipt modal in the finance Payments & Spend page
   * specifically needs the full audit (admin re-approvals weren't
   * visible because status doesn't change between individual approvals,
   * only when the auto-transition fires after both are done).
   *
   * Visibility scope is identical to getTimeline.
   */
  async getAudit(currentUser: AuthenticatedUser, id: string) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: {
        departmentId: true,
        createdById: true,
        paymentAssigneeId: true,
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // Associate Finance is authorised for an indent ONLY if this one was
    // assigned to it.
    //
    // The name said "owns" but the test was merely "is an Associate Finance",
    // so it short-circuited the guard for EVERY indent. That matched the old
    // middle-position rule (open anything, money blanked), and it is the hole
    // behind by-id, timeline and audit: the list hides those rows, and this
    // handed them straight back to anyone holding an id.
    //
    // Still checked HERE rather than falling through to the tests below,
    // because this role has no department and is not in GLOBAL_ROLES — every
    // one of those would be false and it would be refused even for work it
    // was genuinely sent.
    const afOwns =
      this.isAssociateFinance(currentUser) && indent.paymentAssigneeId === currentUser.id;

    const GLOBAL_ROLES: UserRole[] = [
      UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE,
      // ASSOCIATE_FINANCE deliberately NOT here — narrowed to its own payment
      // assignments above rather than granted org-wide read.
      UserRole.INVENTORY, UserRole.LAB,
    ];
    const isGlobal = GLOBAL_ROLES.includes(currentUser.role);
    const isCreatorOrResponsible =
      indent.createdById === currentUser.id ||
      indent.responsiblePersons.some(rp => rp.userId === currentUser.id);
    const adminDeptIds = getAdminDepartmentIds(currentUser) ?? [];
    const inAdminScope = adminDeptIds.includes(indent.departmentId);
    const inOwnDept = currentUser.departmentId === indent.departmentId;

    if (!afOwns && !isGlobal && !isCreatorOrResponsible && !inAdminScope && !inOwnDept) {
      // NotFound, not Forbidden — matching assertCanAccessIndent, whose comment
      // states the reason: "Throws NotFoundException for both 'doesn't exist'
      // and 'exists but out of scope' so probing IDs leaks zero information."
      // These two paths said 403 instead, which confirms the indent is real.
      // With the lists now scoped, an id plus a 403/404 difference is exactly
      // how someone would map the register they are not allowed to see.
      throw new NotFoundException('Indent not found');
    }

    // Three audit streams, merged chronologically:
    //   - IndentStatusLog: status transitions
    //   - ApprovalHistory: individual approvals + handoffs
    //   - InventoryEvent: post-receipt activity (stock-in, stock-out of
    //     items linked to this indent). Lets the audit follow the
    //     indent's effect on inventory all the way through to which
    //     downstream requests it ended up fulfilling — important
    //     for back-order indents where the whole point is "this
    //     indent topped up stock so requests X, Y, Z could be issued."
    const [statusLogs, approvalLogs, inventoryEvents] = await Promise.all([
      this.prisma.indentStatusLog.findMany({
        where: { indentId: id },
        orderBy: { createdAt: 'asc' },
        include: { changedBy: { select: { id: true, name: true, role: true } } },
      }),
      this.prisma.approvalHistory.findMany({
        where: { entityType: 'INDENT', entityId: id },
        orderBy: { createdAt: 'asc' },
        include: { performedBy: { select: { id: true, name: true, role: true } } },
      }),
      this.prisma.inventoryEvent.findMany({
        where: { indentId: id },
        orderBy: { createdAt: 'asc' },
        include: {
          inventoryItem: { select: { name: true, unit: true } },
          performedBy: { select: { id: true, name: true, role: true } },
          componentRequest: { select: { serialNo: true, createdBy: { select: { name: true } } } },
        },
      }),
    ]);

    const events = [
      ...statusLogs.map((log) => ({
        kind: 'status' as const,
        id: log.id,
        createdAt: log.createdAt,
        fromStatus: log.fromStatus,
        toStatus: log.toStatus,
        notes: log.notes,
        actor: log.changedBy,
      })),
      ...approvalLogs.map((log) => ({
        kind: 'approval' as const,
        id: log.id,
        createdAt: log.createdAt,
        action: log.action,
        notes: log.notes,
        actor: log.performedBy,
      })),
      ...inventoryEvents.map((ev) => ({
        kind: 'inventory' as const,
        id: ev.id,
        createdAt: ev.createdAt,
        eventType: ev.eventType,
        quantityChange: Number(ev.quantityChange),
        stockAfter: Number(ev.stockAfter),
        itemName: ev.inventoryItem?.name,
        itemUnit: ev.inventoryItem?.unit,
        requestSerialNo: ev.componentRequest?.serialNo,
        requestForUser: ev.componentRequest?.createdBy?.name,
        notes: ev.notes,
        actor: ev.performedBy,
      })),
    ];
    events.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    return events;
  }

  /**
   * Get procurement dashboard stats.
   */
  /**
   * Org-wide indent aggregates for the dashboards.
   *
   * Now takes the caller purely so an ASSOCIATE_FINANCE viewer gets its own
   * assignments rather than the whole organisation's numbers — the tiles were
   * the one place its access hadn't been narrowed, and a total is a
   * disclosure too. Every other role's numbers are unchanged.
   */
  async getDashboardStats(currentUser?: AuthenticatedUser) {
    // An Associate Finance is scoped to its OWN assigned work here, exactly as
    // every list now is (see findAll). Counts, spend and the activity feed all
    // narrow together, so the dashboard and the list beside it agree.
    //
    // This briefly went the other way — counts org-wide, money hidden — to fix
    // a dashboard reading "0 active indents" while the list showed rows. That
    // matched the middle-position model the lists had at the time. The owner
    // then settled the rule the other way: an associate sees nothing it has
    // not been sent. Under that rule the two screens agree again, because BOTH
    // are assigned-only, and a count of other people's work is exactly the
    // disclosure the rule exists to prevent.
    //
    // The spend totals are still blanked to null rather than zeroed, because
    // ₹0 reads as "nothing was spent" instead of "not yours to see".
    const isAF = !!currentUser && this.isAssociateFinance(currentUser);
    const afScope = currentUser ? this.associateFinanceScope(currentUser) : {};
    // One groupBy over status carries every per-status count AND spend sum, so
    // all the count/spend metrics below are derived from it in memory instead
    // of being issued as separate COUNT/AGGREGATE round-trips. Only the
    // date-filtered "overdue" metric needs its own query (the groupBy can't
    // express the expectedDeliveryDate predicate).
    const [byStatus, recentLogs, overdueDeliveries] = await Promise.all([
      this.prisma.indent.groupBy({ by: ['status', 'currency'], _count: true, _sum: { grandTotal: true }, where: afScope }),
      // The activity feed narrows too: a status change on an indent an AF
      // cannot open would otherwise name the serial, the mover and the amount.
      this.prisma.indentStatusLog.findMany({
        where: Object.keys(afScope).length ? { indent: afScope } : {},
        orderBy: { createdAt: 'desc' },
        take: 15,
        include: {
          indent: { select: { serialNo: true, grandTotal: true, currency: true } },
          changedBy: { select: { name: true } },
        },
      }),
      // Overdue: ORDERED / IN_TRANSIT / PARTIALLY_RECEIVED past expectedDeliveryDate
      // (a partial indent can still be late on the shipments yet to land).
      this.prisma.indent.count({
        where: {
          ...afScope,
          status: { in: ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'] },
          expectedDeliveryDate: { lt: new Date() },
        },
      }),
    ]);

    // Collapse the (status, currency) groups to one row per status, with the
    // spend converted to INR — the tiles are labelled ₹, and adding raw totals
    // across currencies counted USD 3,000 as ₹3,000.
    const perStatus = new Map<string, { count: number; inr: number }>();
    for (const g of byStatus) {
      const row = perStatus.get(g.status) ?? { count: 0, inr: 0 };
      row.count += g._count;
      row.inr += toInr(Number(g._sum.grandTotal || 0), g.currency);
      perStatus.set(g.status, row);
    }
    const countIn = (statuses: string[]) =>
      [...perStatus].filter(([st]) => statuses.includes(st)).reduce((n, [, r]) => n + r.count, 0);
    const spendIn = (statuses: string[]) =>
      [...perStatus].filter(([st]) => statuses.includes(st)).reduce((n, [, r]) => n + r.inr, 0);
    const presentStatuses = [...perStatus.keys()];

    const totalActive = countIn(presentStatuses.filter(s => !['RECEIVED', 'REJECTED', 'CANCELLED'].includes(s)));
    const needsMyAction = countIn(['APPROVED', 'QUOTATION_IN_PROGRESS', 'PAYMENT_DONE']);
    const awaitingPayment = countIn(['AWAITING_PAYMENT']);
    const withVendors = countIn(['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED']);
    const totalSpendApproved = isAF ? null : spendIn(presentStatuses.filter(s => !['PENDING', 'REJECTED', 'CANCELLED'].includes(s)));
    const totalSpendReceived = isAF ? null : spendIn(['RECEIVED']);

    const statusBreakdown = [...perStatus].map(([status, r]) => ({
      status,
      count: r.count,
      totalSpend: isAF ? null : r.inr,
    }));

    // The feed keeps its serials and status changes; only the money goes.
    if (isAF) {
      for (const log of recentLogs as any[]) {
        if (log?.indent) log.indent.grandTotal = null;
      }
    }

    return {
      totalActive,
      needsMyAction,
      awaitingPayment,
      withVendors,
      overdueDeliveries,
      totalSpendApproved,
      totalSpendReceived,
      statusBreakdown,
      recentLogs,
      // Lets the UI render "—" with a reason rather than a misleading ₹0.
      ...(isAF ? { amountsRedacted: true } : {}),
    };
  }

  /**
   * Returns the caller's indent-derived "claims" — RECEIVED indents they
   * created (or are responsible for) that bumped an inventory item's stock.
   * Each row: { indent, inventoryItemId, name, originalQty, purchasedQty }
   * - originalQty = qty at the moment the indent was raised (immutable)
   * - purchasedQty = what procurement actually bought (current qty on the item)
   * When inventoryItemId is provided, results are filtered to just that item.
   *
   * The request form uses this to tell the requester "you raised IND-XXX for
   * 5 of this; procurement bought 3 — claim up to 3 here."
   */
  async getMyClaims(currentUser: AuthenticatedUser, inventoryItemId?: string) {
    // Legacy-data fallback: indent items raised before receiveFromIndent
    // backfilled inventoryItemId have a null FK, so a strict
    // `{ inventoryItemId }` filter would hide them. When asked about a
    // specific inventory item, ALSO accept indent items whose (name) matches
    // the target inventory item — gated by the parent indent's departmentId
    // to keep cross-dept name collisions out. Going forward (post-fix in
    // receiveFromIndent) the FK is set at receive time so this fallback
    // becomes a no-op.
    let target: { name: string; departmentId: string | null } | null = null;
    if (inventoryItemId) {
      target = await this.prisma.inventoryItem.findUnique({
        where: { id: inventoryItemId },
        select: { name: true, departmentId: true },
      });
    }

    // Claims are valid once stock has actually landed: fully RECEIVED indents,
    // and PARTIALLY_RECEIVED ones too — a vendor's shipment that's been shelved
    // is claimable immediately even while sibling vendors are still in transit.
    // (The shelved lines carry a backfilled inventoryItemId, so the item-match
    // filter below naturally scopes to what's actually in stock.)
    const baseWhere: any = {
      status: { in: ['RECEIVED', 'PARTIALLY_RECEIVED'] },
      OR: [
        { createdById: currentUser.id },
        { responsiblePersons: { some: { userId: currentUser.id } } },
      ],
    };

    // Build the item-match filter. The direct FK match (a) always applies.
    // The legacy name-fallback (b) is dept-scoped to keep cross-dept name
    // collisions out — and since Indent.departmentId is REQUIRED (never null),
    // it can only ever match when the target item itself has a department.
    // Omitting it for null-dept (global) items is therefore loss-free AND
    // avoids constructing `departmentId: null`, which Prisma rejects on a
    // required field ("Argument `departmentId` is missing" → 500).
    let where: any = baseWhere;
    if (inventoryItemId && target) {
      const itemMatch: any[] = [
        // (a) direct FK match — the post-fix world
        { items: { some: { inventoryItemId } } },
      ];
      if (target.departmentId != null) {
        // (b) legacy fallback — orphaned indent line, same dept + name
        itemMatch.push({
          departmentId: target.departmentId,
          items: { some: { inventoryItemId: null, name: { equals: target.name, mode: 'insensitive' } } },
        });
      }
      where = { AND: [baseWhere, { OR: itemMatch }] };
    }

    const indents = await this.prisma.indent.findMany({
      where,
      select: {
        id: true,
        serialNo: true,
        status: true,
        actualDeliveryDate: true,
        projectId: true,
        departmentId: true,
        items: {
          select: { id: true, name: true, qty: true, originalQty: true, assignedToUserQty: true, unit: true, inventoryItemId: true },
        },
      },
      orderBy: { actualDeliveryDate: 'desc' },
    });

    // A PARTIALLY_RECEIVED indent has only some vendors' shipments shelved; the
    // rest haven't physically arrived, so only the shelved lines are claimable.
    // Those lines reliably carry a backfilled inventoryItemId (the per-vendor
    // receive path always sets it, and partial indents are always
    // post-migration — there are no legacy null-FK lines to preserve here).
    // Drop the not-yet-received lines so they don't masquerade as in-stock.
    for (const i of indents) {
      if ((i as any).status === 'PARTIALLY_RECEIVED') {
        i.items = i.items.filter((it: any) => it.inventoryItemId != null);
      }
    }
    // Post-filter the item rows to just the matching ones (Prisma's nested
    // select can return all items from an indent even when only one matched
    // the outer where). Match by FK, or by (name + same dept) for legacy.
    if (inventoryItemId && target) {
      const targetName = target.name.toLowerCase();
      for (const i of indents) {
        i.items = i.items.filter((it: any) =>
          it.inventoryItemId === inventoryItemId ||
          (it.inventoryItemId === null && i.departmentId === target!.departmentId && (it.name || '').toLowerCase() === targetName)
        );
      }
    }

    // Flatten to one row per (indent × item) — the UI lists each line.
    // `claimableQty` is the cap that should be displayed/respected in the
    // request form: explicit assignedToUserQty when set (procurement made an
    // explicit split for stock-up over-orders), else originalQty (the user's
    // original request), else current qty (legacy data fallback).
    return indents.flatMap(i => i.items.map(it => {
      const purchased = Number(it.qty);
      const original = Number(it.originalQty ?? it.qty);
      const assigned = it.assignedToUserQty != null ? Number(it.assignedToUserQty) : null;
      const claimable = assigned ?? Math.min(original, purchased);
      return {
        indentId: i.id,
        indentSerial: i.serialNo,
        receivedAt: i.actualDeliveryDate,
        // Carried over so the request form can pre-fill these without an extra
        // round trip — the notification deep-link drops the user straight into
        // the form, so any data we can fill from the indent saves clicks.
        projectId: i.projectId,
        departmentId: i.departmentId,
        inventoryItemId: it.inventoryItemId,
        itemName: it.name,
        unit: it.unit,
        originalQty: original,
        purchasedQty: purchased,
        // null = no explicit split; equal to originalQty by convention
        assignedToUserQty: assigned,
        claimableQty: claimable,
        // For requester clarity: how much of the purchase landed in general
        // stock (zero in the "all-for-user" case).
        toGeneralStockQty: Math.max(0, purchased - claimable),
      };
    }));
  }
}

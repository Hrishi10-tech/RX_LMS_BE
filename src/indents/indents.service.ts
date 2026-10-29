import { customsApplicable } from './customs-scope.util';
import { fmtDateIST } from '../common/utils/ist-day.util';
import { isBeforeTodayIST } from '../common/utils/ist-day.util';
import { Injectable, BadRequestException, NotFoundException, ForbiddenException, ConflictException } from '@nestjs/common';
import { managerCoversUser, managersCoveringUser } from '../common/utils/manager-scope.util';
import { PrismaClient, IndentStatus, UserRole, VendorOrderStatus, ShipmentStage } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { CEO_APPROVAL_THRESHOLD, HIGH_VALUE_USER_INDENT_BUMP_THRESHOLD, toInr, toInrForApprovalGate, rollupWithVendorGst, isAllowedCurrency, ALLOWED_CURRENCIES, ceoApprovalRequiredFor } from '../common/config/thresholds';
import { generateSerial } from '../common/utils/serial-generator.util';
import { fmtMoney, fmtMoneyOrTbd } from '../common/utils/money.util';
import { fmtPaymentMethod } from '../common/utils/payment-method.util';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { ASSIGNABLE_USER } from '../common/utils/assignable-user.util';
import { NON_ASSIGNABLE_RESPONSIBLE_ROLES } from '../common/utils/assignable-roles.util';
import { SAFE_USER_SELECT } from '../common/utils/safe-user-select.util';
import { CreateIndentDto, UpdateIndentStatusDto, UpdateIndentSlipDto } from './dto';
import { QuotationService } from '../quotations/quotation.service';
import { IndentItemsService } from './indent-items.service';
import { ApprovalHistoryService } from '../approval-history';
import { NotificationsService } from '../notifications/notifications.service';
import { BomFulfillmentService } from '../bom-lists/bom-fulfillment.service';
import { IndentApprovalService } from './indent-approval.service';
import { loadRaiserApproval, raiserApprovalStamp, RAISER_APPROVAL_NOTE } from './raiser-approval.util';
import { planVendorOrderResync } from './vendor-order-resync.util';

// State machine: which transitions are allowed
const ALLOWED_TRANSITIONS: Record<string, string[]> = {
  // No REJECTED here: rejecting is an approver's decision and goes through the
  // approval endpoints (tech / CEO / manager), which check the approver is the
  // right person for that department and record why. Through this generic
  // route Procurement could reject any department's pending indent. No screen
  // sends it; withdrawing your own is CANCELLED.
  PENDING: ['APPROVED', 'CANCELLED'],
  // No skip-forward via this generic endpoint. PAYMENT_DONE is set ONLY by
  // markPaid (FINANCE-only; requires a transaction id + receipt + tech/CEO
  // approval) and AWAITING_PAYMENT by the Finalise/sendToFinance paths (which
  // validate vendor allocations). Letting a status PATCH jump APPROVED/QIP
  // straight to PAYMENT_DONE / ORDERED / AWAITING_PAYMENT bypassed all of that —
  // those targets are removed. The forward path is strictly linear; CANCELLED
  // stays available from every live state.
  APPROVED: ['QUOTATION_IN_PROGRESS', 'CANCELLED'],
  // QUOTATION_IN_PROGRESS may ONLY be pushed forward by requesting
  // AWAITING_PAYMENT, because that is the single target guarded by the
  // firm-price re-approval block below (validate allocations, then bounce to
  // PENDING for tech/CEO re-sign at the quoted price). Requesting
  // READY_FOR_PAYMENT directly used to be legal and skipped that block
  // entirely — procurement could park an indent at READY_FOR_PAYMENT with
  // tech/CEO still PENDING and then hand it to Finance, defeating the
  // four-eyes gate on the firm price. The legitimate route still reaches
  // READY_FOR_PAYMENT: the request comes in as AWAITING_PAYMENT and, when both
  // gates are already valid at the firm total, the service re-routes it to
  // READY_FOR_PAYMENT *after* validating.
  QUOTATION_IN_PROGRESS: ['AWAITING_PAYMENT', 'CANCELLED'],
  // READY_FOR_PAYMENT → AWAITING_PAYMENT belongs to sendToFinance ONLY, which
  // performs a race-safe conditional claim and materialises the vendor orders.
  // Allowing it through the generic PATCH skipped that entirely.
  READY_FOR_PAYMENT: ['CANCELLED'],
  // PAYMENT_DONE is set ONLY by the FINANCE-only markPaid / markVendorOrderPaid
  // flow (dedicated endpoints; atomic AWAITING_PAYMENT→PAYMENT_DONE claim that
  // requires a transaction id + receipt + valid tech/CEO approval). ORDERED is
  // reached only after payment (PAYMENT_DONE→ORDERED, below). Neither is a legal
  // target of the generic status PATCH from here — listing them let a
  // non-FINANCE role (PROCUREMENT/ADMIN/creator) mark an indent paid or place an
  // order with no proof of payment, bypassing the entire finance gate. Only
  // CANCELLED remains reachable from AWAITING_PAYMENT via this endpoint.
  AWAITING_PAYMENT: ['CANCELLED'],
  // PAYMENT_DONE → AWAITING_PAYMENT is the "retry payment" path: finance's
  // first attempt failed on the vendor side (bank reversed, gateway timeout,
  // portal rejected) and we need to re-queue for a fresh payment. The
  // service-layer logic only allows this branch when dto.retryPayment is
  // explicitly set, and clears paid* fields so the next mark-paid flow
  // starts clean. Without that flag, paid→awaiting wouldn't make sense.
  PAYMENT_DONE: ['ORDERED', 'IN_TRANSIT', 'CANCELLED', 'AWAITING_PAYMENT'],
  // PARTIALLY_RECEIVED is reachable once at least one vendor's shipment has been
  // shelved while others are still in transit (set by the receive path, which
  // writes status directly — but we list it here so the generic PATCH endpoint
  // recognises the state and its only forward move, to fully RECEIVED).
  ORDERED: ['IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  IN_TRANSIT: ['PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'],
  PARTIALLY_RECEIVED: ['RECEIVED', 'CANCELLED'],
};

/**
 * Clears the manager stage back to waiting. `managerApprovalSkipped` is left
 * alone — it records that nobody manages the requester, which an edit does
 * not change.
 */
const MANAGER_SIGNATURE_RESET = {
  managerApprovalStatus: 'PENDING' as const,
  managerApprovedById: null,
  managerApprovedAt: null,
  managerApprovalBypassedById: null,
  managerApprovalBypassedAt: null,
};

// Who holds the indent at each status
const STATUS_HOLDERS: Record<string, string> = {
  PENDING: 'Department Admin',
  APPROVED: 'Procurement Team',
  QUOTATION_IN_PROGRESS: 'Procurement Team',
  READY_FOR_PAYMENT: 'Procurement Team',
  AWAITING_PAYMENT: 'Finance Team',
  PAYMENT_DONE: 'Procurement Team',
  ORDERED: 'Vendor',
  IN_TRANSIT: 'In Transit',
  PARTIALLY_RECEIVED: 'Inventory',
  RECEIVED: 'Completed',
  REJECTED: 'Rejected',
  CANCELLED: 'Cancelled',
};

// Human-readable status descriptions for notifications
const STATUS_DESCRIPTIONS: Record<string, string> = {
  PENDING: 'Submitted — waiting for admin approval',
  APPROVED: 'Approved — procurement is working on it',
  REJECTED: 'Rejected by admin',
  QUOTATION_IN_PROGRESS: 'Procurement is getting vendor quotes',
  READY_FOR_PAYMENT: 'Approvals cleared — procurement selecting payment method',
  AWAITING_PAYMENT: 'Sent to finance for payment',
  PAYMENT_DONE: 'Payment processed — placing order',
  ORDERED: 'Order placed with vendor',
  IN_TRANSIT: 'Shipped — delivery expected soon',
  PARTIALLY_RECEIVED: 'Partially received — some items in stock, rest still in transit',
  RECEIVED: 'Items received in inventory',
  CANCELLED: 'Indent cancelled',
};

// Short, human status label for notification TITLES (the raw enum reads as a
// shouty "AWAITING PAYMENT"). The body still carries the fuller
// STATUS_DESCRIPTIONS sentence.
const STATUS_LABEL: Record<string, string> = {
  PENDING: 'submitted',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  QUOTATION_IN_PROGRESS: 'getting quotes',
  READY_FOR_PAYMENT: 'ready for payment',
  AWAITING_PAYMENT: 'sent for payment',
  PAYMENT_DONE: 'paid',
  ORDERED: 'ordered',
  IN_TRANSIT: 'on its way',
  PARTIALLY_RECEIVED: 'partly received',
  RECEIVED: 'received',
  CANCELLED: 'cancelled',
};
const statusLabel = (s: string) => STATUS_LABEL[s] || s.replace(/_/g, ' ').toLowerCase();

// Forward-only rank for the procurement band. Statuses NOT in this map
// (PENDING / APPROVED / QUOTATION_IN_PROGRESS / REJECTED) aren't
// vendor-order-driven, so the rollup never advances them.
const INDENT_ROLLUP_RANK: Partial<Record<IndentStatus, number>> = {
  READY_FOR_PAYMENT: 0,
  AWAITING_PAYMENT: 1,
  PAYMENT_DONE: 2,
  ORDERED: 3,
  IN_TRANSIT: 4,
  PARTIALLY_RECEIVED: 5,
  RECEIVED: 6,
};

/**
 * Pure decision core of the indent-status rollup (see
 * `IndentsService.recomputeIndentStatus`). Given the parent indent's CURRENT
 * status and the statuses of ALL its vendor orders, returns the status the
 * indent should advance to — or `null` for "no change".
 *
 * Forward-only: never returns a status earlier than `current` within the
 * procurement band, so it can't drag an ORDERED indent back to PAYMENT_DONE.
 * Exported (free function, not a method) so the transition table is
 * unit-testable without a database.
 *
 *   active = vendor orders with status !== CANCELLED
 *   - orders exist but ALL cancelled               → CANCELLED (unless already RECEIVED/CANCELLED)
 *   - active.every(RECEIVED)                        → RECEIVED
 *   - active.some(RECEIVED) (mixed)                 → PARTIALLY_RECEIVED
 *   - active.every(∈ IN_TRANSIT,RECEIVED)           → IN_TRANSIT
 *   - active.every(∈ ORDERED,IN_TRANSIT,RECEIVED)   → ORDERED
 *   - active.every(∈ PAID,ORDERED,IN_TRANSIT,RECEIVED) → PAYMENT_DONE
 *   - else / not a forward move                     → null
 */
export function deriveIndentRollupTarget(
  current: IndentStatus,
  orderStatuses: VendorOrderStatus[],
): IndentStatus | null {
  if (orderStatuses.length === 0) return null;
  const active = orderStatuses.filter((s) => s !== VendorOrderStatus.CANCELLED);

  // Every vendor order cancelled → the indent itself is dead (B2). Never
  // resurrect-then-cancel a fully-received indent; stay idempotent on CANCELLED.
  if (active.length === 0) {
    if (current === IndentStatus.RECEIVED || current === IndentStatus.CANCELLED) return null;
    return IndentStatus.CANCELLED;
  }

  const all = (set: VendorOrderStatus[]) => active.every((s) => set.includes(s));
  const some = (s: VendorOrderStatus) => active.some((x) => x === s);

  let target: IndentStatus | null = null;
  if (all([VendorOrderStatus.RECEIVED])) target = IndentStatus.RECEIVED;
  else if (some(VendorOrderStatus.RECEIVED)) target = IndentStatus.PARTIALLY_RECEIVED;
  else if (all([VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED])) target = IndentStatus.IN_TRANSIT;
  else if (all([VendorOrderStatus.ORDERED, VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED])) target = IndentStatus.ORDERED;
  else if (all([VendorOrderStatus.PAID, VendorOrderStatus.ORDERED, VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED])) target = IndentStatus.PAYMENT_DONE;
  if (!target || target === current) return null;

  // Forward-only guard: only advance, and only within the procurement band.
  const curRank = INDENT_ROLLUP_RANK[current];
  const tgtRank = INDENT_ROLLUP_RANK[target];
  if (curRank == null || tgtRank == null || tgtRank <= curRank) return null;
  return target;
}

// Forward-only rank for a single line's physical journey. null (not shipped) = 0.
const SHIPMENT_STAGE_RANK: Record<ShipmentStage, number> = {
  IN_TRANSIT: 1,
  CUSTOMS: 2,
  REACHED: 3,
};

/**
 * Derive a vendor order's lifecycle status from its allocations' per-line
 * shipment stages. Post-order, the line stages are the SINGLE source of truth
 * for where a shipment is — so VendorOrder.status (and, through it, the indent
 * rollup) can never disagree with what procurement marked on each line:
 *
 *   - every line REACHED                                   → RECEIVED
 *   - some line shipped (IN_TRANSIT / CUSTOMS / REACHED)   → IN_TRANSIT
 *     but not all reached                                    (CUSTOMS is just an
 *                                                             in-transit leg held
 *                                                             at customs)
 *   - no line has moved yet                                → ORDERED
 *
 * Only meaningful once the order is ORDERED+. Forward-only: never drags an
 * order back (ORDERED < IN_TRANSIT < RECEIVED). Returns null for "no change"
 * (money-phase / terminal orders, or no advance). Exported as a free function
 * so the table is unit-testable without a database.
 */
export function deriveVendorOrderShipmentStatus(
  current: VendorOrderStatus,
  stages: (ShipmentStage | null)[],
): VendorOrderStatus | null {
  // Only placed orders track shipment; money-phase + terminal orders are untouched.
  const TRACKABLE: VendorOrderStatus[] = [
    VendorOrderStatus.ORDERED,
    VendorOrderStatus.IN_TRANSIT,
    VendorOrderStatus.RECEIVED,
  ];
  if (!TRACKABLE.includes(current) || stages.length === 0) return null;

  let target: VendorOrderStatus;
  if (stages.every((s) => s === ShipmentStage.REACHED)) target = VendorOrderStatus.RECEIVED;
  else if (stages.some((s) => s != null)) target = VendorOrderStatus.IN_TRANSIT;
  else target = VendorOrderStatus.ORDERED;

  if (target === current) return null;
  const RANK: Record<string, number> = { ORDERED: 1, IN_TRANSIT: 2, RECEIVED: 3 };
  if (RANK[target] <= RANK[current]) return null; // forward-only
  return target;
}

/**
 * Indent statuses in which a vendor order can still be paid.
 *
 * Exactly the states where per-vendor progress is expected to be mixed:
 * everything earlier (nothing sent to Finance yet) and everything terminal
 * (CANCELLED / REJECTED / RECEIVED) is refused, as is any order not itself
 * AWAITING_PAYMENT.
 *
 * At module scope because it now has two callers — the per-vendor mark-paid
 * guard and payment assignment, which should only delegate indents that
 * actually have something left to pay. Two copies would drift.
 */
const PER_VENDOR_PAYABLE_INDENT_STATUSES: string[] = [
  'AWAITING_PAYMENT',
  'PAYMENT_DONE',
  'ORDERED',
  'IN_TRANSIT',
  'PARTIALLY_RECEIVED',
];

@Injectable()
export class IndentsService {
  constructor(
    private prisma: PrismaClient,
    private itemsService: IndentItemsService,
    private approvalHistory: ApprovalHistoryService,
    private notificationsService: NotificationsService,
    private quotationService: QuotationService,
    private bomFulfillment: BomFulfillmentService,
    private indentApproval: IndentApprovalService,
  ) {}

  /**
   * Creates a new indent.
   */
  async create(currentUser: AuthenticatedUser, createDto: CreateIndentDto) {
    return this.prisma.$transaction(async (tx) => {
      return this.createInTx(tx, currentUser, createDto);
    });
  }

  /**
   * Transactional core of indent creation. Pulled out so the BOM-list submit
   * flow can call it inside ONE outer transaction (atomic batch spawn:
   * if the indent creation fails, the entire BOM submit including the
   * sibling ComponentRequests rolls back).
   *
   * `opts.bomListId` is set when this indent is being spawned from a BOM
   * submission so the back-ref chip ("from BOM-005") can render later.
   * `opts.suppressManagerNotifications` skips the per-indent manager pings —
   * the BOM submitter sends ONE summary notification per stakeholder
   * instead, to avoid spamming approvers with separate request+indent
   * messages on a single submit.
   */
  async createInTx(
    tx: any,
    currentUser: AuthenticatedUser,
    createDto: CreateIndentDto,
    opts: { bomListId?: string; suppressManagerNotifications?: boolean; createdById?: string } = {},
  ) {
    if (createDto.items.length === 0) {
      throw new BadRequestException('Indent must have at least one item');
    }

    // Department scope check. Without this, a USER could raise an indent
    // for a different department by editing the request payload — the
    // UI auto-fills from profile but the API blindly accepted whatever
    // the client sent (confirmed live: user1 in Electronic dept
    // successfully created an indent under Design dept).
    //
    // Rules:
    //   - USER / MANAGER / LAB: must match their own departmentId.
    //   - ADMIN: must be one of their administered departments.
    //   - SUPER_ADMIN / PROCUREMENT / FINANCE / INVENTORY / ASSOCIATE_FINANCE:
    //     anywhere (these are org-wide roles that span all departments).
    //   - BOM-spawned indents (`opts.bomListId`) bypass — the BOM
    //     already ran its own scope check at submit time.
    if (!opts.bomListId) {
      const role = currentUser.role;
      if (role === 'USER' || role === 'MANAGER' || role === 'LAB') {
        if (currentUser.departmentId !== createDto.departmentId) {
          throw new ForbiddenException(
            `You can only raise indents under your own department.`,
          );
        }
      } else if (role === 'ADMIN') {
        const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
        if (!adminDeptIds.includes(createDto.departmentId)) {
          throw new ForbiddenException(
            `You can only raise indents under departments you administer.`,
          );
        }
      }
      // SUPER_ADMIN + PROCUREMENT + FINANCE + INVENTORY + ASSOCIATE_FINANCE:
      // org-wide, no check — these are central roles that span every
      // department, so they may raise an indent under any of them.
    }

    // Validate every line's currency against the allowed set BEFORE rolling up.
    // The edit path validates per-patch (see getOrCreateActive branch); the
    // create path skipped it, which let an unknown/dirty currency code through
    // (the DTO field is a bare @IsString). That matters for the CEO gate: a
    // MIXED-currency indent carrying a dirty code hits rollupTotals' INR-
    // normalising branch, where lenient toInr falls back to a 1:1 rate for the
    // unknown code — under-counting a high-value line so it can slip under the
    // ₹20k CEO bar. (A SINGLE dirty currency is already safe because the gate's
    // toInrForApprovalGate fails closed; a dirty line laundered into an INR
    // mixed-total is not.) Reject it here so the gate can't be dodged.
    for (const item of createDto.items || []) {
      if (!isAllowedCurrency(item.currency)) {
        throw new BadRequestException(
          `"${item.name}": currency "${item.currency}" is not supported. Use one of ${ALLOWED_CURRENCIES.join(', ')}.`,
        );
      }
    }

    // Per-line currency: roll the items up into one { grandTotal, currency }.
    // Single-currency indents keep their native total + currency; a mix
    // normalises to an INR total (currency = 'INR') so the number is meaningful.
    const { grandTotal, currency } = this.itemsService.rollupTotals(createDto.items);

    // Emergency flag is a priority marker only — it does NOT auto-approve.
    // A non-empty reason is required so Finance + Procurement see the justification.
    if (createDto.emergency && !(createDto.emergencyReason && createDto.emergencyReason.trim())) {
      throw new BadRequestException('A reason is required when marking an indent as emergency.');
    }

    // --- Approval gating ---
    // Indents always need Tech approval. CEO approval kicks in when grandTotal ≥ ₹20,000.
    // (Category-driven auto-approval applies to component requests, not indents.)
    //
    // Every indent is created PENDING with both approvals PENDING. One raised
    // by its own approver (an admin of this department, or a Super Admin) is
    // signed straight after, through the same transition a live approval runs
    // — see raiser-approval.util.ts.
    const status: IndentStatus = IndentStatus.PENDING;

    // Drop SUPER_ADMIN ids — system account, not assignable as a responsible person.
    // Failing loud on unresolved UUIDs (instead of silent drop) catches stale
    // frontend caches after a user is deactivated — confirmed live: posting a
    // valid-format UUID that didn't match a real user used to create the
    // indent with 0 RPs and no error. The requester thought they assigned
    // an approver; nobody actually got pinged.
    const respIds = createDto.responsiblePersonIds.length > 0
      ? (await tx.user.findMany({
          // Block LAB / global operational roles (and SUPER_ADMIN) from being
          // ADDED as accountable parties; the creator is exempt (auto-added
          // as "Me" even when their own role is one of the blocked ones).
          where: {
            id: { in: createDto.responsiblePersonIds },
            ...ASSIGNABLE_USER,
            OR: [
              { role: { notIn: NON_ASSIGNABLE_RESPONSIBLE_ROLES } },
              { id: currentUser.id },
            ],
          },
          select: { id: true },
        })).map((u: any) => u.id)
      : [];
    if (respIds.length !== createDto.responsiblePersonIds.length) {
      const missing = createDto.responsiblePersonIds.filter((id) => !respIds.includes(id));
      throw new BadRequestException(
        `One or more selected responsible persons no longer exist or aren't assignable: ${missing.join(', ')}. Refresh and pick again.`,
      );
    }

    // Serial Generation logic
    const serialNo = await generateSerial(tx, 'indent', 'IND');

    const itemsForDb = this.itemsService.prepareItemsForInsertion(createDto.items);

    // (currency is derived above from rollupTotals — single currency keeps its
    // own, a mix normalises to INR.)

    const currentHolder = 'Department Admin';

    // Owner = who the indent belongs to AND who chose the responsible persons:
    // the caller, or the BOM creator on a routed spawn (opts.createdById).
    // Attribution + the self-skip below key off this, not currentUser (the
    // approver running a BOM route).
    const ownerId = opts.createdById ?? currentUser.id;

    const indent = await tx.indent.create({
      data: {
        serialNo,
        projectId: createDto.projectId,
        emergency: createDto.emergency,
        emergencyReason: createDto.emergency ? (createDto.emergencyReason || '').trim() : null,
        grandTotal,
        currency,
        status,
        departmentId: createDto.departmentId,
        // Owner = the requester. A BOM-routed spawn passes opts.createdById =
        // the BOM creator so the indent shows up in the creator's feed and
        // their manager's teamScope queue, not the approver's.
        createdById: ownerId,
        currentHolder,
        holderSince: new Date(),
        techApprovalStatus: 'PENDING',
        ceoApprovalStatus: 'PENDING',
        ...(opts.bomListId ? { bomListId: opts.bomListId } : {}),
        items: {
          create: itemsForDb,
        },
        responsiblePersons: {
          create: respIds.map((id: string) => ({ userId: id }))
        }
      },
      include: { items: true, responsiblePersons: true }
    });

    await this.approvalHistory.logAction(tx, 'INDENT', indent.id, 'CREATED', currentUser.id);

    // Seed the user-facing timeline (the Track modal reads from indentStatusLog).
    // Without this, freshly-raised indents showed "No timeline data" until the
    // first status change. fromStatus is null because there's no prior state.
    await tx.indentStatusLog.create({
      data: {
        indentId: indent.id,
        fromStatus: null,
        toStatus: status,
        changedById: currentUser.id,
        notes: createDto.emergency
          ? `Emergency indent raised — ${(createDto.emergencyReason || '').trim()}`
          : 'Indent raised',
      },
    });

    // Keyed on the owner, not the caller: on a BOM route the caller is the
    // approver running the route, and it is the person who RAISED the indent
    // whose own signature it would otherwise be waiting on. Decided here,
    // applied at the end, so the "you're responsible" notes go out before the
    // "approved" one.
    const raiserApproval = await loadRaiserApproval(tx, ownerId, createDto.departmentId);

    // Notify everyone the owner named as responsible (super-admin already
    // stripped). Skip the owner themselves, and credit the owner — not
    // currentUser, who on a BOM route is the approver, not who picked them.
    const adderName =
      ownerId === currentUser.id
        ? currentUser.name
        : (await tx.user.findUnique({ where: { id: ownerId }, select: { name: true } }))?.name ?? 'the requester';
    await this.notificationsService.createManyNotifications(
      respIds
        .filter((rpId: string) => rpId !== ownerId)
        .map((rpId: string) => ({
          userId: rpId,
          type: 'INFO' as const,
          title: `You're now responsible for ${serialNo}`,
          message: `${adderName} added you. You'll get updates here as it moves along.`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        })),
      tx,
    );

    // Plain-language summary of WHAT is being ordered, so an approver doesn't
    // have to open the indent to see what it's for. Names are already loaded
    // (indent.items include, above) — no extra query.
    const itemNames = (indent.items || []).map((i: any) => i.name).filter(Boolean);
    const itemSummary =
      itemNames.length === 0 ? `${indent.items?.length || 0} item(s)`
      : itemNames.length === 1 ? itemNames[0]
      : itemNames.length === 2 ? `${itemNames[0]} and ${itemNames[1]}`
      : `${itemNames[0]} + ${itemNames.length - 1} more`;
    const amountBit = grandTotal > 0 ? ` — ${fmtMoney(grandTotal, currency)}` : ' — price not set yet';

    // Notify the dept admins (they own the first approval) and — when the
    // grandTotal crosses the CEO threshold — super-admins (CEO). Skipped on a
    // BOM submit since the BOM submitter sends one consolidated message.
    if (!opts.suppressManagerNotifications) {
      // Nobody to ask when the raiser's own signature already cleared it.
      if (!raiserApproval.tech) {
        const deptAdmins = await tx.adminDepartment.findMany({
          // Approvers only. AdminDepartment is deliberately overloaded — for an ADMIN it
          // means "administers this department", for a LAB user it means "this lab SERVES
          // this department" (see users.service.ts). Notifying the whole table asked LAB
          // members to approve things the service then refuses them: the approval guard is
          // role === ADMIN, so the banner said "Needs your approval" and the click came
          // back 403. Filter to the role that can actually act.
          where: { departmentId: createDto.departmentId, user: { role: UserRole.ADMIN } },
          select: { userId: true },
        });
        await this.notificationsService.createManyNotifications(
          deptAdmins
            .filter((ad: { userId: string }) => ad.userId !== currentUser.id)
            .map((ad: { userId: string }) => ({
              userId: ad.userId,
              type: 'INFO' as const,
              title: `Needs your approval — ${serialNo}`,
              // adderName, not currentUser.name — on a BOM route the caller is the
              // approver (e.g. "Manager One"), but the indent belongs to the BOM
              // creator/requester. Credit the actual requester so the approver
              // isn't shown as having raised it.
              message: `${adderName} raised it for ${itemSummary}${amountBit}. Review to get it moving.`,
              relatedEntityId: indent.id,
              relatedEntityType: 'INDENT',
            })),
          tx,
        );
      }

      // High-value heads-up for the CEO. While the CEO lane is REQUIRED this is
      // an actionable WARNING ("nothing moves until you sign"). While it's
      // optional (the default) the CEO still gets told about big spend — losing
      // that visibility was never the point — but as an INFO that tells the
      // truth: tech approval alone will carry it forward.
      const ceoMustSign = ceoApprovalRequiredFor(grandTotal, currency);
      if (!raiserApproval.ceo && (ceoMustSign || toInr(grandTotal, currency) >= CEO_APPROVAL_THRESHOLD())) {
        const ceos = await tx.user.findMany({ where: { role: UserRole.SUPER_ADMIN }, select: { id: true } });
        await this.notificationsService.createManyNotifications(
          ceos
            .filter((ceo: { id: string }) => ceo.id !== currentUser.id)
            .map((ceo: { id: string }) => ({
              userId: ceo.id,
              type: ceoMustSign ? ('WARNING' as const) : ('INFO' as const),
              title: ceoMustSign ? `Needs your approval — ${serialNo}` : `High-value order raised — ${serialNo}`,
              message: ceoMustSign
                ? `${adderName} raised it for ${itemSummary} — ${fmtMoney(grandTotal, currency)}. Needs your sign-off.`
                : `${adderName} raised it for ${itemSummary} — ${fmtMoney(grandTotal, currency)}. FYI — tech approval alone will carry it.`,
              relatedEntityId: indent.id,
              relatedEntityType: 'INDENT',
            })),
          tx,
        );
      }

      // Tell the requester's managers — every manager who covers them, the
      // same set the approve path accepts (direct links AND the department
      // tree), not just direct links. And say what is actually asked of them:
      // in a department where the manager must approve first, this is their
      // queue item, not an FYI. Skipped when the raiser approved it themselves.
      if (!raiserApproval.tech && ownerId !== undefined) {
        const managerIds = (await managersCoveringUser(tx, ownerId)).filter((m: string) => m !== currentUser.id && m !== ownerId);
        const dept = await tx.department.findUnique({ where: { id: createDto.departmentId }, select: { indentApprovalMode: true } });
        const managerMustSign = dept?.indentApprovalMode === 'MANAGER_REQUIRED';
        await this.notificationsService.createManyNotifications(
          managerIds.map((managerId: string) => ({
            userId: managerId,
            type: 'INFO' as const,
            title: managerMustSign ? `Needs your approval — ${serialNo}` : `${adderName} raised an indent — ${serialNo}`,
            message: managerMustSign
              ? `${adderName} raised it for ${itemSummary}${amountBit}. Your department needs the manager to approve first.`
              : `${adderName} raised it for ${itemSummary}${amountBit}. You can approve it on Team Approvals; the admin's approval is enough on its own.`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }
    }

    // The auto-approval moves the row on; hand back what is stored, not the
    // PENDING snapshot taken at insert.
    if (raiserApproval.tech) {
      await this.indentApproval.applyRaiserApproval(tx, indent.id);
      return tx.indent.findUnique({ where: { id: indent.id }, include: { items: true, responsiblePersons: true } });
    }
    return indent;
  }

  /**
   * Updates an indent's items in bulk. Body shape:
   *   { items: [{ id, qty?, unitAmount?, name?, partNumber?, description?, url?, purpose?, unit?, currency? }] }
   * Each item is matched by `id` (must belong to this indent). `qty * unitAmount`
   * is recomputed for the row, and `grandTotal` is re-summed across all items.
   *
   * Editable only while PENDING or APPROVED. The previous version only touched
   * the *first* item regardless of which row the user edited, which silently
   * lost edits on multi-item indents.
   *
   * Authorization:
   *   - SUPER_ADMIN / PROCUREMENT: any indent.
   *   - ADMIN: indents in their administered departments.
   *   - MANAGER / USER / LAB: only indents they themselves created.
   */
  async updateIndent(currentUser: AuthenticatedUser, id: string, body: any) {
    const indent = await this.prisma.indent.findUnique({ where: { id } });
    if (!indent) throw new NotFoundException('Indent not found');
    // Editable while the indent is still pre-payment. Once Finance has paid
    // (PAYMENT_DONE, ORDERED, IN_TRANSIT, RECEIVED), changing items would lie
    // about what money was actually spent on — block from then on. While in
    // QUOTATION_IN_PROGRESS procurement may edit names, qty, unit prices —
    // the indent will be re-approved at the firm quote before payment anyway.
    if (!['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS'].includes(indent.status)) {
      throw new BadRequestException(`Cannot edit indents in ${indent.status} status`);
    }

    // A manager reviewing someone else's indent may change its quantities
    // before signing. assertCanModifyIndent is ownership-only for MANAGER —
    // "You can only modify indents you raised yourself" — which left the
    // approver able to say yes or no to a number and nothing in between, the
    // same dead end the component-request approval had. BOM review has
    // allowed exactly this for managers all along (BOM_APPROVER_ROLES).
    //
    // Narrow on purpose: PENDING only, somebody else's indent, and only a
    // manager who actually covers the requester. It is not widened inside
    // assertCanModifyIndent because that guard also gates deleteIndent and
    // updateStatus, which should stay ownership-only.
    // FINANCE counts as Associate Finance's manager (managerCoversUser).
    const approvingManager =
      (currentUser.role === UserRole.MANAGER || currentUser.role === UserRole.FINANCE) &&
      indent.status === IndentStatus.PENDING &&
      indent.createdById !== currentUser.id &&
      (await managerCoversUser(this.prisma, currentUser, indent.createdById));

    if (approvingManager) {
      this.assertIndentEditable(indent);
    } else {
      this.assertCanModifyIndent(currentUser, indent);
    }

    // Optimistic concurrency.
    //
    // Two people editing one indent used to overwrite each other in silence:
    // A saves qty 7, B saves qty 99 from a view loaded before that, both get
    // 200, and A's edit is gone with nothing said. The state-transition
    // endpoints on this same entity already refuse that — send-to-finance and
    // mark-paid both return 409 "was just acted on by someone else" — so the
    // field-edit path was the odd one out, and it is the one where the loss is
    // invisible.
    //
    // Enforced only when the caller SENDS a token. A client that does not is
    // no worse off than before, which keeps this from breaking anything that
    // has not been taught to send one.
    if (body.expectedUpdatedAt !== undefined && body.expectedUpdatedAt !== null) {
      const current = indent.updatedAt?.toISOString();
      if (String(body.expectedUpdatedAt) !== current) {
        throw new ConflictException(
          `${indent.serialNo} was changed by someone else while you were editing it. Reopen it to see their version — saving now would overwrite their work.`,
        );
      }
    }

    const incoming: any[] = Array.isArray(body.items) ? body.items : [];
    if (incoming.length === 0 && body.qty === undefined) {
      return indent;
    }

    // Post-PENDING edits route to the active Quotation, NOT the Indent.
    // The indent itself is the user's original request and stays frozen.
    // Procurement edits live on the Quotation — which is what re-approval
    // works against and what powers the projected unit/total in the UI.
    if (indent.status !== 'PENDING') {
      const quotation = await this.quotationService.getOrCreateActive(id);
      // Currency lives on the IndentItem (the quotation has no currency column —
      // it derives each line's currency from the linked IndentItem). So a
      // currency change during quoting is written straight to the IndentItem,
      // validated against the allowed set, before the totals are re-summed.
      const curPatches = incoming.filter((p: any) => p.currency !== undefined);
      for (const p of curPatches) {
        const cur = String(p.currency).toUpperCase().trim();
        if (!isAllowedCurrency(cur)) {
          throw new BadRequestException(`Item ${p.id}: currency must be one of ${ALLOWED_CURRENCIES.join(', ')}.`);
        }
        const owned = await this.prisma.indentItem.updateMany({
          where: { id: p.id, indentId: id },
          data: { currency: cur },
        });
        if (owned.count === 0) throw new BadRequestException(`Item ${p.id} does not belong to this indent.`);
      }
      // Forward qty/unitAmount edits to the quotation. Currency-only edits are
      // forwarded too (as no-op qty/price patches) purely to re-trigger the
      // currency-aware indent mirror inside updateItems — which re-sums the
      // grandTotal + currency from the now-updated IndentItem currencies and
      // invalidates any stale approval.
      const qPatches = incoming
        .filter((p: any) => p.qty !== undefined || p.unitAmount !== undefined || p.currency !== undefined)
        .map((p: any) => ({ indentItemId: p.id, qty: p.qty, unitAmount: p.unitAmount }));
      if (qPatches.length > 0) {
        await this.quotationService.updateItems(currentUser, quotation.id, qPatches);
        // (updateItems now handles the indent.grandTotal + currency mirror AND
        // stale-approval invalidation internally — no need to re-fetch and
        // mirror again here.)
      }
      return this.prisma.indent.findUnique({ where: { id }, include: { items: true }});
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.indentItem.findMany({ where: { indentId: id } });
      if (existing.length === 0) return indent;

      // A PENDING indent can already carry a firm quote: the firm-price
      // re-approval sends a quoted indent back to PENDING. Its price then lives
      // on the quotation, and IndentItem still holds the requester's original
      // ask — so re-summing the lines below replaced the quoted ₹25,725 with
      // the ₹12,500 ask, and the CEO check and the payment gate then judged the
      // wrong number. Wording edits are fine; quantity and price belong to the
      // quote, which Procurement changes.
      const firmQuote = await tx.quotation.findFirst({
        where: { indentId: id, status: { in: ['DRAFT', 'SUBMITTED'] } },
        select: { id: true },
      });
      if (firmQuote) {
        const byId = new Map(existing.map((r) => [r.id, r]));
        const repriced = incoming.some((p: any) => {
          const row = byId.get(p.id);
          return !!row && (
            (p.qty !== undefined && Number(p.qty) !== Number(row.qty)) ||
            (p.unitAmount !== undefined && Number(p.unitAmount) !== Number(row.unitAmount)) ||
            (p.currency !== undefined && String(p.currency).toUpperCase() !== row.currency)
          );
        }) || body.qty !== undefined;
        if (repriced) {
          throw new BadRequestException(
            `${indent.serialNo} already has a quote from Procurement, so its quantities and prices are set there. ` +
              'Ask Procurement to change the quote; names, links and purpose can still be edited here.',
          );
        }
      }

      // Advance the concurrency token. These edits write to IndentItem (or the
      // active Quotation) and never to the Indent row itself, so `updatedAt`
      // would otherwise stand still and the check above would never fire.
      // Inside the transaction, so a failed edit does not burn the token and
      // give the next editor a spurious conflict.
      await tx.indent.update({ where: { id }, data: { updatedAt: new Date() } });

      // Backwards-compat: legacy `body.qty` (no item id) still updates the first item.
      if (incoming.length === 0 && body.qty !== undefined) {
        const first = existing[0];
        const newQty = Number(body.qty);
        // Same cap as the create DTO — the legacy code path only checked
        // `< 1` so a `body.qty: 200000` slipped through and produced an
        // indent for ₹20M.
        if (!Number.isFinite(newQty) || newQty <= 0 || newQty > 100_000) {
          throw new BadRequestException('qty must be more than 0 and at most 1,00,000.');
        }
        await tx.indentItem.update({
          where: { id: first.id },
          data: { qty: newQty, total: newQty * Number(first.unitAmount) },
        });
      }

      // Mirror of the CreateIndentItemDto rules. The PATCH path was
      // previously `@Body() body: any` and applied each patch field
      // straight to the DB — meaning every create-time guard (URL
      // pseudo-protocol regex, name/purpose IsNotEmpty, qty/unit caps)
      // was bypassed on update. Confirmed live: PATCH set url to
      // "javascript:alert(1)", qty to 200,000, name to "". All accepted.
      // Centralising the rules here keeps CREATE and UPDATE in sync.
      const QTY_CAP = 100_000;
      const UNIT_AMOUNT_CAP = 10_000_000;
      const URL_REGEX = /^https?:\/\/[^\s]+$/i;
      const validateItemPatch = (row: any, patch: any, qty: number, unitAmount: number) => {
        if (!Number.isFinite(qty) || qty <= 0 || qty > QTY_CAP) {
          throw new BadRequestException(`Item ${row.id}: qty must be more than 0 and at most ${QTY_CAP.toLocaleString('en-IN')}.`);
        }
        if (!Number.isFinite(unitAmount) || unitAmount < 0 || unitAmount > UNIT_AMOUNT_CAP) {
          throw new BadRequestException(`Item ${row.id}: unitAmount must be between 0 and ${UNIT_AMOUNT_CAP.toLocaleString('en-IN')}.`);
        }
        if (patch.name !== undefined) {
          const trimmed = String(patch.name).trim();
          if (!trimmed) throw new BadRequestException(`Item ${row.id}: name cannot be blank.`);
          if (trimmed.length > 255) throw new BadRequestException(`Item ${row.id}: name must be 255 characters or fewer.`);
          patch.name = trimmed;
        }
        if (patch.url !== undefined) {
          const trimmed = String(patch.url).trim();
          // URL is optional — a blank clears it (stored as '' since the column
          // is non-null). Only enforce the http(s) format when one is provided.
          if (trimmed && !URL_REGEX.test(trimmed)) {
            throw new BadRequestException(`Item ${row.id}: URL must start with http:// or https:// (no javascript:, data:, or other pseudo-protocols).`);
          }
          if (trimmed.length > 2048) throw new BadRequestException(`Item ${row.id}: URL is too long.`);
          patch.url = trimmed;
        }
        if (patch.purpose !== undefined) {
          const trimmed = String(patch.purpose).trim();
          if (!trimmed) throw new BadRequestException(`Item ${row.id}: purpose cannot be blank.`);
          patch.purpose = trimmed;
        }
        if (patch.unit !== undefined) {
          const trimmed = String(patch.unit).trim();
          if (!trimmed) throw new BadRequestException(`Item ${row.id}: unit cannot be blank.`);
          patch.unit = trimmed;
        }
        if (patch.currency !== undefined) {
          const cur = String(patch.currency).toUpperCase().trim();
          if (!isAllowedCurrency(cur)) {
            throw new BadRequestException(`Item ${row.id}: currency must be one of ${ALLOWED_CURRENCIES.join(', ')}.`);
          }
          patch.currency = cur;
        }
      };

      const byId = new Map(existing.map(i => [i.id, i]));
      // Collect qty changes so we can notify the requester + responsible
      // persons after the transaction commits. Originally these edits were
      // silent — the user only saw "amount changed" via the bounce-for-
      // re-approval flow, never the actual qty delta.
      const qtyChanges: { name: string; oldQty: number; newQty: number; unit: string }[] = [];
      for (const patch of incoming) {
        const row = byId.get(patch.id);
        if (!row) {
          throw new BadRequestException(`Item ${patch.id} does not belong to this indent.`);
        }
        const newQty = patch.qty !== undefined ? Number(patch.qty) : Number(row.qty);
        const newUnitAmount = patch.unitAmount !== undefined ? Number(patch.unitAmount) : Number(row.unitAmount);
        validateItemPatch(row, patch, newQty, newUnitAmount);
        if (newQty !== Number(row.qty)) {
          qtyChanges.push({ name: row.name, oldQty: Number(row.qty), newQty, unit: row.unit });
        }
        await tx.indentItem.update({
          where: { id: row.id },
          data: {
            qty: newQty,
            unitAmount: newUnitAmount,
            total: newQty * newUnitAmount,
            // NOTE: originalQty is intentionally NOT updated here — it's the
            // creation-time snapshot, not the edited value.
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.partNumber !== undefined ? { partNumber: patch.partNumber } : {}),
            ...(patch.description !== undefined ? { description: patch.description } : {}),
            ...(patch.url !== undefined ? { url: patch.url } : {}),
            ...(patch.purpose !== undefined ? { purpose: patch.purpose } : {}),
            ...(patch.unit !== undefined ? { unit: patch.unit } : {}),
            ...(patch.currency !== undefined ? { currency: patch.currency } : {}),
          },
        });
      }

      const updatedItems = await tx.indentItem.findMany({ where: { indentId: id } });
      // Per-line currency aware: native sum if uniform, INR-normalised if mixed.
      // With a firm quote the total is the quote's and stays as it is (see above).
      const { grandTotal, currency } = firmQuote
        ? { grandTotal: Number(indent.grandTotal), currency: indent.currency }
        : this.itemsService.rollupTotals(updatedItems);
      // Amount-reset gap (audit I1): mirror the stale-approval invalidation that
      // saveAllocations already does. When an item edit moves the grand total,
      // any prior approval whose recorded amount no longer matches is reset to
      // PENDING so the indent can't stay "approved" at a stale number.
      const techStaleAmount = indent.techApprovalStatus === 'APPROVED' &&
        indent.techApprovedAtAmount != null &&
        Number(indent.techApprovedAtAmount).toFixed(2) !== grandTotal.toFixed(2);
      const ceoStaleAmount = indent.ceoApprovalStatus === 'APPROVED' &&
        (indent.ceoApprovedAtAmount == null ||
         Number(indent.ceoApprovedAtAmount).toFixed(2) !== grandTotal.toFixed(2));
      // A changed amount means a different purchase from the one the manager
      // signed — their approval resets with Tech's and the CEO's.
      const managerStale = ((indent as any).managerApprovalStatus === 'APPROVED' || !!(indent as any).managerApprovalBypassedAt) &&
        Number(indent.grandTotal).toFixed(2) !== grandTotal.toFixed(2);
      let updated = await tx.indent.update({
        where: { id },
        data: {
          grandTotal,
          currency,
          ...(managerStale ? MANAGER_SIGNATURE_RESET : {}),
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

      // An approver's own indent re-signs at the new total instead of waiting
      // on itself. Only when this edit is what cleared the signature: one the
      // raiser revoked on purpose is a hold, and stays one.
      const resigned = (techStaleAmount || ceoStaleAmount) && await this.indentApproval.applyRaiserApproval(tx, id);
      if (resigned) {
        updated = await tx.indent.findUniqueOrThrow({ where: { id } });
      } else if (techStaleAmount || ceoStaleAmount) {
        // An edit that moved the total just cleared a sign-off. The quote paths
        // already told the approvers when that happened; this one said nothing,
        // so the indent quietly reappeared in their queue.
        await this.quotationService.notifyApprovalsInvalidated(tx, id, {
          techStale: !!techStaleAmount,
          ceoStale: !!ceoStaleAmount,
          newTotal: grandTotal,
          currency,
          actorId: currentUser.id,
          actorName: currentUser.name,
        });
      }

      // A quantity change left a notification but no permanent record. The
      // notification is read once and gone; the history is what anyone asks
      // later when the number on the indent is not the number that was asked
      // for. It matters more now that an approving manager can change another
      // person's quantities on the way to signing.
      if (qtyChanges.length > 0) {
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, 'ITEMS_EDITED', currentUser.id,
          `Quantity ${qtyChanges.map(c => `${c.name}: ${c.oldQty} → ${c.newQty} ${c.unit}`).join('; ')}`,
        );
      }

      // Notify the requester + responsible persons whenever qty changes — they
      // raised the indent expecting N units, and any change (up or down)
      // affects what they can claim once it's received. Skip when the editor
      // is themselves the creator (no point notifying yourself).
      if (qtyChanges.length > 0 && currentUser.id !== indent.createdById) {
        const recipients = new Set<string>([indent.createdById]);
        const rps = await tx.indentResponsiblePerson.findMany({ where: { indentId: id }, select: { userId: true }});
        for (const rp of rps) recipients.add(rp.userId);
        recipients.delete(currentUser.id);
        const lines = qtyChanges.map(c => `${c.name}: ${c.oldQty} → ${c.newQty} ${c.unit}`).join('; ');
        await this.notificationsService.createManyNotifications(
          [...recipients].map((uid) => ({
            userId: uid,
            type: 'WARNING' as const,
            title: `Quantities changed — ${indent.serialNo}`,
            message: `${currentUser.name} updated the quantities on your indent ${indent.serialNo}: ${lines}.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }

      return updated;
    });
  }

  /**
   * Authorization helper for updateIndent / deleteIndent. The endpoint-level
   * @Roles guard lets these roles through; this enforces the per-indent scope.
   */
  /**
   * Statuses at which an indent is still editable.
   *
   * The line is `sendToFinance`, which moves READY_FOR_PAYMENT →
   * AWAITING_PAYMENT: once it's with Finance, money is being moved against a
   * specific set of lines at a specific total, and changing them underneath
   * that is how a payment ends up not matching what was approved. Everything
   * from AWAITING_PAYMENT onward — paid, ordered, in transit, received — is
   * settled history.
   *
   * Note this was previously unbounded: assertCanModifyIndent checked who the
   * caller was and never what state the indent was in, so the owner of an
   * already-RECEIVED indent could still edit its lines.
   */
  private static readonly EDITABLE_STATUSES: string[] = [
    IndentStatus.PENDING,
    IndentStatus.APPROVED,
    IndentStatus.REJECTED,
    IndentStatus.QUOTATION_IN_PROGRESS,
    IndentStatus.READY_FOR_PAYMENT,
  ];

  private assertIndentEditable(indent: { status: string; serialNo?: string }) {
    if (!IndentsService.EDITABLE_STATUSES.includes(indent.status)) {
      throw new BadRequestException(
        `${indent.serialNo ?? 'This indent'} can no longer be edited — it has already been sent for payment.`,
      );
    }
  }

  private assertCanModifyIndent(currentUser: AuthenticatedUser, indent: any) {
    this.assertIndentEditable(indent);
    this.assertIndentScope(currentUser, indent);
  }

  /**
   * Who may act on this indent at all — the role / department / ownership part
   * of assertCanModifyIndent, without the "not paid yet" rule.
   *
   * Status changes need exactly this and not the other. They are how a paid
   * indent moves on (Ordered, In transit, Received) or is cancelled with a
   * refund, so routing them through the "can still be edited" check refused
   * every one of them — for everyone, the Super Admin included — the moment an
   * indent reached Finance. The state machine in updateStatus decides which
   * moves are legal from which status.
   */
  private assertIndentScope(currentUser: AuthenticatedUser, indent: any) {
    const role = currentUser.role;
    if (role === UserRole.SUPER_ADMIN || role === UserRole.PROCUREMENT) return;
    if (role === UserRole.ADMIN) {
      const deptIds = getAdminDepartmentIds(currentUser) ?? [];
      if (!deptIds.includes(indent.departmentId)) {
        throw new ForbiddenException('You can only modify indents in your administered departments.');
      }
      return;
    }
    // MANAGER, USER, LAB: ownership only.
    if (indent.createdById !== currentUser.id) {
      throw new ForbiddenException('You can only modify indents you raised yourself.');
    }
  }

  /**
   * The requester re-submits their own request slip.
   *
   * The two edit paths each cover a different slice, which is why the
   * frontend's Edit button was calling a route that did not exist and 404ing
   * on every save:
   *   - `PATCH /indents/:id`      patches lines BY ID and refuses an id it does
   *                               not already know, so it cannot add or remove.
   *   - `updateSlip` (here)        replaces the slip wholesale — add, edit AND
   *                                remove lines in one save, plus the header
   *                                fields the requester chose.
   *
   * PENDING only, deliberately narrower than EDITABLE_STATUSES. Two reasons:
   *
   * 1. Once an indent leaves PENDING, `updateIndent` routes edits to the active
   *    Quotation and treats the indent itself as the frozen original request.
   *    A wholesale slip replace after that would contradict that design.
   * 2. `QuotationItem.indentItemId` and `VendorAllocation.indentItemId` are
   *    ON DELETE CASCADE. Removing a line the requester dropped would silently
   *    take procurement's quotation line and vendor allocation with it, with no
   *    error and nothing in the audit trail. The status check makes that
   *    unreachable; the explicit artefact check below is the belt to its braces,
   *    because status is a proxy for the real invariant and this one is not
   *    something to get wrong quietly.
   *
   * Any approval already granted is cleared and the approvers are told:
   * approving an indent is approving a specific list of
   * things, and that list just changed. An indent nobody has signed off yet
   * (the common case for a PENDING row) skips the notification rather than
   * announcing that a non-existent approval was undone.
   */
  async updateSlip(currentUser: AuthenticatedUser, id: string, dto: UpdateIndentSlipDto) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: {
        id: true, serialNo: true, status: true, departmentId: true, createdById: true,
        techApprovalStatus: true, ceoApprovalStatus: true, approvedById: true,
        managerApprovalStatus: true, managerApprovalBypassedAt: true,
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    if (indent.status !== IndentStatus.PENDING) {
      throw new BadRequestException(
        `${indent.serialNo} is ${indent.status} — the whole slip can only be re-submitted while it is still pending. ` +
          'Add a line with "Add items" instead, or ask procurement to adjust the quotation.',
      );
    }

    // Ownership + the shared editable-window check (USER/MANAGER/LAB: own
    // indents only; ADMIN: administered departments; SUPER_ADMIN/PROCUREMENT:
    // anywhere).
    this.assertCanModifyIndent(currentUser, indent);

    // The real invariant behind the PENDING gate: nothing downstream may depend
    // on these lines, because replacing them deletes rows that CASCADE.
    const [quotationCount, allocationCount, spawnedRequestCount] = await Promise.all([
      this.prisma.quotation.count({ where: { indentId: id } }),
      this.prisma.vendorAllocation.count({ where: { indentItem: { indentId: id } } }),
      this.prisma.componentRequest.count({ where: { sourceIndentItem: { indentId: id } } }),
    ]);
    if (quotationCount > 0 || allocationCount > 0 || spawnedRequestCount > 0) {
      const what = [
        quotationCount > 0 ? `${quotationCount} quotation(s)` : null,
        allocationCount > 0 ? `${allocationCount} vendor allocation(s)` : null,
        spawnedRequestCount > 0 ? `${spawnedRequestCount} issued request(s)` : null,
      ].filter(Boolean).join(', ');
      throw new BadRequestException(
        `${indent.serialNo} already has ${what} attached to its lines, so the slip can no longer be replaced — ` +
          'editing a line now would discard that work. Edit the individual lines instead.',
      );
    }

    const items = dto.items ?? [];
    if (items.length === 0) throw new BadRequestException('An indent must have at least one item.');

    // Same currency allow-list the create path applies. Skipping it lets a
    // dirty code into rollupTotals' INR-normalising branch, where a lenient
    // 1:1 fallback can under-count a line past the CEO approval bar.
    for (const item of items) {
      if (!isAllowedCurrency(item.currency)) {
        throw new BadRequestException(
          `"${item.name}": currency "${item.currency}" is not supported. Use one of ${ALLOWED_CURRENCIES.join(', ')}.`,
        );
      }
    }

    const emergency = dto.emergency ?? false;
    if (emergency && !(dto.emergencyReason && dto.emergencyReason.trim())) {
      throw new BadRequestException('A reason is required when marking an indent as emergency.');
    }

    // A project id that does not resolve would otherwise surface as a raw
    // foreign-key 500 instead of a message the requester can act on.
    if (dto.projectId) {
      const project = await this.prisma.project.findUnique({
        where: { id: dto.projectId },
        select: { id: true },
      });
      if (!project) {
        throw new BadRequestException('That project no longer exists. Refresh and pick again.');
      }
    }

    // Resolve responsible persons the same way createInTx does, and fail loud
    // on an id that does not resolve: a stale frontend cache used to leave an
    // indent with zero accountable people and no error, so the requester
    // believed they had assigned someone and nobody was ever pinged.
    let respIds: string[] | null = null;
    if (dto.responsiblePersonIds) {
      const found = dto.responsiblePersonIds.length > 0
        ? (await this.prisma.user.findMany({
            where: {
              id: { in: dto.responsiblePersonIds },
              ...ASSIGNABLE_USER,
              OR: [
                { role: { notIn: NON_ASSIGNABLE_RESPONSIBLE_ROLES } },
                { id: indent.createdById },
              ],
            },
            select: { id: true },
          })).map((u) => u.id)
        : [];
      if (found.length !== dto.responsiblePersonIds.length) {
        const missing = dto.responsiblePersonIds.filter((rid) => !found.includes(rid));
        throw new BadRequestException(
          `One or more selected responsible persons no longer exist or aren't assignable: ${missing.join(', ')}. Refresh and pick again.`,
        );
      }
      respIds = found;
    }

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.indentItem.findMany({
        where: { indentId: id },
        select: { id: true },
      });
      const existingIds = new Set(existing.map((i: { id: string }) => i.id));

      // An id the caller sent that isn't on THIS indent is rejected rather than
      // treated as a new line — otherwise a mistyped or cross-indent id would
      // quietly insert a duplicate instead of updating anything.
      const incomingIds = items.map((i) => i.id).filter((v): v is string => !!v);
      const foreign = incomingIds.filter((iid) => !existingIds.has(iid));
      if (foreign.length > 0) {
        throw new BadRequestException(`Item(s) ${foreign.join(', ')} do not belong to this indent.`);
      }

      // Lines the requester removed from the slip.
      const keptIds = new Set(incomingIds);
      const removedIds = [...existingIds].filter((eid) => !keptIds.has(eid));
      if (removedIds.length > 0) {
        await tx.indentItem.deleteMany({ where: { id: { in: removedIds }, indentId: id } });
      }

      const prepared = this.itemsService.prepareItemsForInsertion(items);

      // Update in place where we have an id, insert where we don't. Note the
      // original* snapshot moves WITH the edit here, unlike a procurement-side
      // change: this is the requester correcting what they are asking for
      // before anyone has approved or quoted it, so "what was originally
      // requested" is what they are re-submitting now.
      for (let i = 0; i < items.length; i++) {
        const line = items[i];
        const data = prepared[i];
        if (line.id) {
          await tx.indentItem.update({ where: { id: line.id }, data });
        } else {
          await tx.indentItem.create({ data: { ...data, indentId: id } });
        }
      }

      // Derive the header money from the lines that are actually there now —
      // never from a client-supplied figure. A single-currency indent keeps its
      // native total; a mix normalises to INR.
      const { grandTotal, currency } = this.itemsService.rollupTotals(items);

      if (respIds) {
        await tx.indentResponsiblePerson.deleteMany({ where: { indentId: id } });
        if (respIds.length > 0) {
          await tx.indentResponsiblePerson.createMany({
            data: respIds.map((userId) => ({ indentId: id, userId })),
          });
        }
      }

      // Was anything actually signed off? Only then is there an approval to
      // clear, and only then are the approvers worth notifying.
      // The manager's signature counts too: they approved a specific list of
      // things, and it just changed, so they sign again like everyone else.
      const managerSigned = indent.managerApprovalStatus === 'APPROVED' || !!indent.managerApprovalBypassedAt;
      const hadApproval =
        indent.techApprovalStatus === 'APPROVED' ||
        indent.ceoApprovalStatus === 'APPROVED' ||
        !!indent.approvedById ||
        managerSigned;

      let updated = await tx.indent.update({
        where: { id },
        data: {
          grandTotal,
          currency,
          emergency,
          emergencyReason: emergency ? (dto.emergencyReason || '').trim() : null,
          // `projectId` is only touched when the key was sent, so an omitted
          // field leaves the existing project alone while an explicit null
          // detaches it ("General / Others" in the form).
          ...(dto.projectId !== undefined ? { projectId: dto.projectId } : {}),
          ...(hadApproval
            ? {
                status: IndentStatus.PENDING,
                techApprovalStatus: 'PENDING',
                techApprovedById: null,
                techApprovedAt: null,
                techApprovedAtAmount: null,
                ceoApprovalStatus: 'PENDING',
                ceoApprovedById: null,
                ceoApprovedAt: null,
                ceoApprovedAtAmount: null,
                approvedById: null,
                approvedAt: null,
                ...MANAGER_SIGNATURE_RESET,
              }
            : {}),
        },
        include: { items: true },
      });

      const changed = [
        `${items.length} line(s)`,
        removedIds.length > 0 ? `${removedIds.length} removed` : null,
      ].filter(Boolean).join(', ');
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'SLIP_UPDATED', currentUser.id,
        `Request slip re-submitted (${changed})${hadApproval ? ' — approval reset' : ''}`,
      );
      // Re-signed if the raiser is its own approver (see updateIndent).
      const resigned = hadApproval && await this.indentApproval.applyRaiserApproval(tx, id);
      if (resigned) {
        updated = await tx.indent.findUniqueOrThrow({ where: { id }, include: { items: true } });
      }

      if (hadApproval && !resigned) {
        await this.notifyApprovalResetAfterEdit(tx, currentUser, indent, changed);
      }

      return updated;
    });
  }

  /**
   * Tell the approvers that an edit sent an indent back to them.
   */
  private async notifyApprovalResetAfterEdit(
    tx: any,
    currentUser: AuthenticatedUser,
    indent: { id: string; serialNo: string; departmentId: string; createdById: string },
    what: string,
  ) {
    const admins = await tx.adminDepartment.findMany({
      where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId },
      select: { userId: true },
    });
    // If it was already with Procurement (being quoted / ready for payment),
    // the edit has pulled it back from them too — they used to keep working
    // on an indent that was no longer approved.
    const procurement = ['APPROVED', 'QUOTATION_IN_PROGRESS', 'READY_FOR_PAYMENT'].includes((indent as any).status)
      ? await tx.user.findMany({ where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null }, select: { id: true } })
      : [];
    const targets = [...new Set([...admins.map((a: any) => a.userId), ...procurement.map((p: any) => p.id), indent.createdById])]
      .filter(uid => uid !== currentUser.id);
    if (targets.length === 0) return;

    await this.notificationsService.createManyNotifications(
      targets.map((userId: string) => ({
        userId,
        type: 'WARNING' as const,
        title: `${indent.serialNo} needs approval again`,
        message: `${currentUser.name} added to ${indent.serialNo} (${what}). Any earlier approval has been cleared — please review it again.`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      })),
      tx,
    );
  }

  /**
   * Procurement hands the indent off to Finance for payment.
   * Inserted between firm-quote re-approval (READY_FOR_PAYMENT) and
   * Finance's AWAITING_PAYMENT queue. Procurement picks the payment
   * method (online / wire / cheque / cash / other) and adds any
   * banking-detail notes the vendor needs.
   *
   * Race-safe: claim via updateMany(where: status=READY_FOR_PAYMENT).
   * If two procurement users click at the same moment, the second one
   * gets a clean conflict instead of two duplicate state transitions.
   */
  async sendToFinance(
    currentUser: AuthenticatedUser,
    id: string,
    body: {
      paymentMethod?: string;
      paymentMethodNotes?: string;
      vendors?: { vendorName: string; currency?: string; paymentMethod: string; paymentMethodNotes?: string }[];
      // Per-item subset send: only these firm-quote lines are handed to Finance
      // now; the rest stay un-sent. Omitted/empty = send everything (today).
      allocationIds?: string[];
    },
  ) {
    const ALLOWED_METHODS = ['ONLINE', 'WIRE_TRANSFER', 'CHEQUE', 'CASH', 'OTHER'];
    const validateMethod = (raw: string, who: string) => {
      const m = (raw || '').trim().toUpperCase();
      if (!m) throw new BadRequestException(`A payment method is required${who ? ` for ${who}` : ''}.`);
      if (!ALLOWED_METHODS.includes(m)) {
        throw new BadRequestException(
          `Invalid payment method "${raw}"${who ? ` for ${who}` : ''}. Use one of: ${ALLOWED_METHODS.join(', ')}.`,
        );
      }
      return m;
    };
    // Per-vendor payment methods — each vendor order (one website checkout) can
    // be paid differently, so Procurement now picks a method PER VENDOR at the
    // hand-off. New shape: body.vendors[]. The legacy single body.paymentMethod
    // is still honoured (applied to every vendor) for backward compatibility.
    const vendorInputs = Array.isArray(body.vendors) ? body.vendors : [];
    const perVendorByKey = new Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>();
    const perVendorByName = new Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>();
    for (const v of vendorInputs) {
      const name = (v.vendorName || '').trim();
      if (!name) throw new BadRequestException('Each vendor payment entry needs a vendorName.');
      const entry = {
        paymentMethod: validateMethod(v.paymentMethod, name),
        paymentMethodNotes: (v.paymentMethodNotes ?? '').trim() || null,
      };
      const cur = (v.currency || 'INR').toUpperCase();
      perVendorByKey.set(`${name}||${cur}`, entry);
      if (!perVendorByName.has(name)) perVendorByName.set(name, entry);
    }
    // Legacy single method (only when no per-vendor array was supplied).
    const legacyMethod = vendorInputs.length === 0 ? validateMethod(body.paymentMethod ?? '', '') : null;
    const legacyNotes = (body.paymentMethodNotes ?? '').trim() || null;

    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: { id: true, serialNo: true, status: true, departmentId: true, grandTotal: true, currency: true, vendorName: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    // Per-item subset send. The FIRST hand-off flips READY_FOR_PAYMENT →
    // AWAITING_PAYMENT; a follow-up "send the rest" runs while the indent is
    // already AWAITING_PAYMENT (held there by the un-sent lines), so it's
    // allowed from both. A full send is still strictly READY_FOR_PAYMENT only
    // (and keeps the reconcile/prune path that the reopen→re-send relies on).
    const isSubsetSend = Array.isArray(body.allocationIds) && body.allocationIds.length > 0;
    if (isSubsetSend) {
      if (indent.status !== 'READY_FOR_PAYMENT' && indent.status !== 'AWAITING_PAYMENT') {
        throw new BadRequestException(
          `Cannot send lines for ${indent.serialNo} to Finance — current status is ${indent.status}, expected READY_FOR_PAYMENT or AWAITING_PAYMENT.`,
        );
      }
    } else if (indent.status !== 'READY_FOR_PAYMENT') {
      throw new BadRequestException(
        `Cannot send ${indent.serialNo} to Finance — current status is ${indent.status}, expected READY_FOR_PAYMENT (firm quote must be re-approved first).`,
      );
    }
    const isFirstHandoff = indent.status === 'READY_FOR_PAYMENT';

    // Indent-level summary for the legacy single fields + audit / notification
    // text. Uniform method → keep it; mixed → 'MULTIPLE' on the indent (the real
    // per-vendor methods live on each VendorOrder) and the text lists them.
    const distinctMethods = Array.from(new Set(Array.from(perVendorByName.values()).map((e) => e.paymentMethod)));
    const uniformMethod = vendorInputs.length > 0 ? (distinctMethods.length === 1 ? distinctMethods[0] : null) : legacyMethod;
    const indentMethod = uniformMethod ?? (vendorInputs.length > 0 ? 'MULTIPLE' : legacyMethod);
    const indentNotes = vendorInputs.length === 0
      ? legacyNotes
      : (uniformMethod ? (Array.from(perVendorByName.values())[0]?.paymentMethodNotes ?? null) : null);
    // Display-only summary — humanize the method code so notification + audit
    // copy reads "Wire / NEFT / RTGS" not "WIRE_TRANSFER". The raw code still
    // lives on indentMethod (persisted to Indent.paymentMethod) untouched.
    const methodSummary = vendorInputs.length === 0
      ? `${fmtPaymentMethod(legacyMethod)}${legacyNotes ? ` · ${legacyNotes}` : ''}`
      : (uniformMethod
          ? `${fmtPaymentMethod(uniformMethod)}${indentNotes ? ` · ${indentNotes}` : ''}`
          : Array.from(perVendorByName.entries()).map(([n, e]) => `${n}: ${fmtPaymentMethod(e.paymentMethod)}`).join(', '));
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      if (isFirstHandoff) {
        // First hand-off — flip READY_FOR_PAYMENT → AWAITING_PAYMENT (race-safe).
        const claim = await tx.indent.updateMany({
          where: { id, status: 'READY_FOR_PAYMENT' },
          data: {
            status: 'AWAITING_PAYMENT',
            paymentMethod: indentMethod,
            paymentMethodNotes: indentNotes,
            paymentHandoffById: currentUser.id,
            paymentHandoffAt: now,
            currentHolder: 'Finance Team',
            holderSince: now,
          },
        });
        if (claim.count !== 1) {
          throw new ConflictException(`${indent.serialNo} was just acted on by someone else — refresh and try again.`);
        }
        await tx.indentStatusLog.create({
          data: {
            indentId: id,
            fromStatus: 'READY_FOR_PAYMENT',
            toStatus: 'AWAITING_PAYMENT',
            changedById: currentUser.id,
            notes: `Payment method: ${methodSummary}${isSubsetSend ? ' · partial send' : ''}`,
          },
        });
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, 'SENT_TO_FINANCE', currentUser.id,
          `Method: ${methodSummary}${isSubsetSend ? ' · partial send (more lines to follow)' : ''}`,
        );
      } else {
        // Follow-up subset send — indent is already AWAITING_PAYMENT (held there
        // by the un-sent lines). No status transition; just record the hand-off.
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, 'SENT_TO_FINANCE', currentUser.id,
          `Additional lines sent to Finance — Method: ${methodSummary}`,
        );
      }

      // Materialise vendor orders. Subset send only touches the SELECTED lines
      // (appending to a vendor's still-unpaid order or creating a new one) and
      // never prunes the un-sent rest; a full send reconciles the whole quote
      // (the path the reopen → re-send relies on).
      if (isSubsetSend) {
        await this.materializeSelectedVendorOrdersTx(tx, id, body.allocationIds!, {
          paymentMethod: legacyMethod,
          paymentMethodNotes: legacyNotes,
          perVendorByKey,
          perVendorByName,
          handoffById: currentUser.id,
          now,
        });
      } else {
        await this.syncVendorOrdersTx(tx, id, {
          paymentMethod: legacyMethod,
          paymentMethodNotes: legacyNotes,
          perVendorByKey,
          perVendorByName,
          handoffById: currentUser.id,
          now,
        });
      }
    });

    // Notify Finance (best-effort — handoff already committed).
    const finance = await this.prisma.user.findMany({
      where: { role: 'FINANCE' as any },
      select: { id: true },
    });
    try {
      await this.notificationsService.createManyNotifications(
        finance.map((f: { id: string }) => ({
          userId: f.id,
          type: 'INFO' as const,
          title: `Ready to pay — ${indent.serialNo}`,
          message: `${fmtMoney(indent.grandTotal, indent.currency)} by ${methodSummary} — sent over by ${currentUser.name}.`,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        })),
      );
    } catch (err) {
      console.error(`[Indents.sendToFinance] notify finance failed for ${indent.serialNo}:`, err);
    }

    return this.prisma.indent.findUnique({ where: { id } });
  }

  /**
   * Materialise / reconcile VendorOrders for an indent from its active
   * quotation's vendor allocations. One VendorOrder per distinct vendor
   * (grouped by vendorName + currency) — each is a separate "website checkout"
   * that Finance pays, procurement orders, and tracking/refund happen on,
   * independently of the others. Idempotent: existing orders are matched by
   * (vendorName, currency) — every one of them, see planVendorOrderResync — and
   * an unpaid one is updated in place; allocations are (re)linked via
   * vendorOrderId; orders whose vendor dropped out of the quote are pruned ONLY
   * while still AWAITING_PAYMENT (paid/ordered orders are financial records).
   */
  private async syncVendorOrdersTx(
    tx: any,
    indentId: string,
    opts: {
      paymentMethod?: string | null;
      paymentMethodNotes?: string | null;
      // Per-vendor methods keyed by `${vendorName}||${CURRENCY}` and by name
      // alone (currency-agnostic fallback). Looked up per group below.
      perVendorByKey?: Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>;
      perVendorByName?: Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>;
      handoffById?: string | null;
      now?: Date;
    },
  ) {
    const now = opts.now ?? new Date();
    // Active (operational) quotation — DRAFT/SUBMITTED, latest version. Same
    // scoping the read path uses, so the orders mirror the firm quote exactly.
    const quotation = await tx.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      orderBy: { version: 'desc' },
      select: { id: true },
    });
    const allocs = await tx.vendorAllocation.findMany({
      where: { indentId, isAlternative: false, quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } } },
      select: { id: true, vendorName: true, vendorContact: true, allocatedQty: true, unitPrice: true, total: true, currency: true, gstPercentage: true, shippingCost: true },
    });
    // Group by vendor identity = name + currency (one website checkout).
    // subtotal accumulates the pre-GST line totals; gstRate is the vendor's rate
    // (same on every row — take max so a stray 0 row can't wipe it); amount is
    // finalised below as subtotal + gstAmount (GST-inclusive = what Finance pays).
    const groups = new Map<string, { vendorName: string; vendorContact: string | null; currency: string; subtotal: number; gstRate: number; gstAmount: number; shipping: number; amount: number; allocationIds: string[] }>();
    for (const a of allocs) {
      const currency = (a.currency || 'INR').toUpperCase();
      const key = `${a.vendorName}||${currency}`;
      let g = groups.get(key);
      if (!g) {
        g = { vendorName: a.vendorName, vendorContact: a.vendorContact ?? null, currency, subtotal: 0, gstRate: 0, gstAmount: 0, shipping: 0, amount: 0, allocationIds: [] };
        groups.set(key, g);
      }
      const line = a.total != null ? Number(a.total) : (Number(a.allocatedQty) || 0) * (Number(a.unitPrice) || 0);
      g.subtotal += line;
      g.gstRate = Math.max(g.gstRate, Number(a.gstPercentage || 0));
      // Per-vendor shipping, charged once — same max rule as the GST rate.
      g.shipping = Math.max(g.shipping, Number(a.shippingCost || 0));
      if (g.vendorContact == null && a.vendorContact) g.vendorContact = a.vendorContact;
      g.allocationIds.push(a.id);
    }
    // Finalise per-vendor GST: gstAmount = round(subtotal × rate/100); the order
    // amount Finance pays is the GST-inclusive subtotal + gstAmount.
    for (const g of groups.values()) {
      g.subtotal = Math.round(g.subtotal * 100) / 100;
      g.gstAmount = Math.round((g.subtotal * g.gstRate) / 100 * 100) / 100;
      g.shipping = Math.round(g.shipping * 100) / 100;
      // Shipping goes on after GST, untaxed (owner, 27 Oct).
      g.amount = Math.round((g.subtotal + g.gstAmount + g.shipping) * 100) / 100;
    }

    const existing = await tx.vendorOrder.findMany({
      where: { indentId },
      // Oldest first, so the unpaid order reused below is the same one every
      // time rather than whichever the database happens to return.
      orderBy: { createdAt: 'asc' },
      // amount + refundStatus are needed by the PAID-order guard below: a paid
      // order's amount is a financial record we must never rewrite on a re-sync
      // (B3), and refundStatus tells us whether its refund is already being
      // chased before we retire it.
      select: { id: true, vendorName: true, currency: true, status: true, amount: true, refundStatus: true },
    });
    // EVERY order per vendor, not one. Batched sends and per-line splits leave
    // a vendor with several orders; a Map of one-per-vendor kept only the last
    // and left the rest paid, so their lines and shipping were charged again on
    // the fresh order. See planVendorOrderResync for the rule.
    const existingByKey = new Map<string, any[]>();
    for (const o of existing as any[]) {
      const k = `${o.vendorName}||${(o.currency || 'INR').toUpperCase()}`;
      existingByKey.set(k, [...(existingByKey.get(k) ?? []), o]);
    }
    const keptIds = new Set<string>();
    const droppedIds = new Set<string>();

    for (const [key, g] of groups) {
      // This vendor's chosen payment method: exact (name+currency) → by name →
      // legacy single fallback. The modal sends one entry per breakdown vendor,
      // so the by-name lookup always resolves in practice.
      const pay = opts.perVendorByKey?.get(key)
        ?? opts.perVendorByName?.get(g.vendorName)
        ?? { paymentMethod: opts.paymentMethod ?? null, paymentMethodNotes: opts.paymentMethodNotes ?? null };
      const plan = planVendorOrderResync(existingByKey.get(key) ?? []);

      // Orders that already took money (PAID / ORDERED / IN_TRANSIT /
      // RECEIVED). Their amount + currency are a financial record of what was
      // actually paid — rewriting them on a re-quote (the old B3 bug) silently
      // corrupted the books and made the seeded refund disagree with the order
      // total. Instead each one is retired (CANCELLED, refund kept/seeded so the
      // money stays recoverable) and the vendor's lines go on ONE order at the
      // re-quoted price below. All of them, because that order charges every
      // line again. The cancelled orders survive the stale-prune below (that
      // only deletes still-AWAITING_PAYMENT rows).
      for (const prior of plan.retire) {
        await tx.vendorOrder.update({
          where: { id: prior.id },
          data: {
            status: VendorOrderStatus.CANCELLED,
            // Safety net: if a refund isn't already being chased (the
            // reorder-with-refund flow usually seeds it first), open one now in
            // the order's own currency so a re-quote that swaps a paid vendor
            // never loses track of the money.
            ...(prior.refundStatus === 'NONE'
              ? {
                  refundStatus: 'PENDING' as const,
                  refundExpectedAmount: Number(prior.amount),
                  refundUpdatedById: opts.handoffById ?? undefined,
                  refundUpdatedAt: now,
                }
              : {}),
          },
        });
        await this.approvalHistory.logAction(
          tx, 'INDENT', indentId, 'VENDOR_ORDER_REQUOTED', opts.handoffById ?? null,
          `${prior.vendorName}: prior ${prior.status} order retired on re-quote — refund tracked; a fresh order was created for the revised price.`,
        );
      }
      // A second unpaid order for the vendor: no money moved on it, and the
      // reused order below takes all of the vendor's lines, so it goes now —
      // before the shipping check, which would otherwise count it.
      if (plan.drop.length) {
        const ids = plan.drop.map((o: any) => o.id);
        await tx.vendorAllocation.updateMany({ where: { vendorOrderId: { in: ids } }, data: { vendorOrderId: null } });
        await tx.vendorOrder.deleteMany({ where: { id: { in: ids } } });
        ids.forEach((id: string) => droppedIds.add(id));
      }

      // Shipping is charged once per vendor (owner, 27 Oct) — the same check the
      // batched send uses. With every paid order of this vendor retired above,
      // nothing live carries it any more and the fresh order charges it in full;
      // the check still guards any order this pass did not retire.
      const shipping = (await this.shippingAlreadyCharged(tx, indentId, g.vendorName, g.currency, plan.reuse?.id)) ? 0 : g.shipping;
      const money = {
        amount: Math.round((g.subtotal + g.gstAmount + shipping) * 100) / 100,
        gstPercentage: g.gstRate || null,
        gstAmount: g.gstAmount,
        shippingAmount: shipping,
        currency: g.currency,
      };

      let orderId: string;
      if (plan.reuse) {
        // Unpaid order — no money has moved, so it's safe to reconcile the
        // amount/currency/method in place against the latest quote.
        orderId = plan.reuse.id;
        await tx.vendorOrder.update({
          where: { id: orderId },
          data: {
            vendorContact: g.vendorContact,
            ...money,
            quotationId: quotation?.id ?? null,
            paymentMethod: pay.paymentMethod,
            paymentMethodNotes: pay.paymentMethodNotes,
            paymentHandoffById: opts.handoffById ?? null,
            paymentHandoffAt: now,
          },
        });
      } else {
        const created = await tx.vendorOrder.create({
          data: {
            indentId,
            quotationId: quotation?.id ?? null,
            vendorName: g.vendorName,
            vendorContact: g.vendorContact,
            ...money,
            status: 'AWAITING_PAYMENT',
            paymentMethod: pay.paymentMethod,
            paymentMethodNotes: pay.paymentMethodNotes,
            paymentHandoffById: opts.handoffById ?? null,
            paymentHandoffAt: now,
          },
          select: { id: true },
        });
        orderId = created.id;
      }
      keptIds.add(orderId);
      await tx.vendorAllocation.updateMany({ where: { id: { in: g.allocationIds } }, data: { vendorOrderId: orderId } });
    }

    // Prune orders whose vendor dropped out of the quote — but only those still
    // AWAITING_PAYMENT. Paid/ordered/received orders are financial records and
    // are never auto-deleted.
    const stale = existing.filter((o: any) => !keptIds.has(o.id) && !droppedIds.has(o.id) && o.status === 'AWAITING_PAYMENT');
    if (stale.length) {
      const staleIds = stale.map((o: any) => o.id);
      await tx.vendorAllocation.updateMany({ where: { vendorOrderId: { in: staleIds } }, data: { vendorOrderId: null } });
      await tx.vendorOrder.deleteMany({ where: { id: { in: staleIds } } });
    }
  }

  /**
   * Materialise vendor orders for ONLY the SELECTED firm-quote lines — the
   * per-item "send some now, the rest later" hand-off. Unlike syncVendorOrdersTx
   * (which reconciles the WHOLE quote and prunes dropped vendors), this is purely
   * ADDITIVE: it never touches an un-selected allocation, so the un-sent lines
   * stay vendorOrderId=null and keep the indent pinned at AWAITING_PAYMENT (see
   * hasUnsentLinesTx) until they're sent too.
   *
   * Selection is scoped to active-quote lines not already on an order, so a stale
   * / double-submitted id can't move a line twice. For each vendor group
   * (name+currency) it APPENDS to that vendor's existing still-AWAITING_PAYMENT
   * order when one exists (the lines join the same pending checkout) or opens a
   * fresh order otherwise. Amounts always foot to the lines actually attached.
   */
  private async materializeSelectedVendorOrdersTx(
    tx: any,
    indentId: string,
    allocationIds: string[],
    opts: {
      paymentMethod?: string | null;
      paymentMethodNotes?: string | null;
      perVendorByKey?: Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>;
      perVendorByName?: Map<string, { paymentMethod: string; paymentMethodNotes: string | null }>;
      handoffById?: string | null;
      now?: Date;
    },
  ) {
    const now = opts.now ?? new Date();
    const quotation = await tx.quotation.findFirst({
      where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
      orderBy: { version: 'desc' },
      select: { id: true },
    });
    // Only un-sent lines from the active quote — scoping out already-linked or
    // foreign ids so a line can never be materialised onto two orders.
    const selected = await tx.vendorAllocation.findMany({
      where: {
        id: { in: allocationIds },
        indentId,
        isAlternative: false, // never materialise an unselected alternative into an order
        vendorOrderId: null,
        quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } },
      },
      select: { id: true, vendorName: true, vendorContact: true, allocatedQty: true, unitPrice: true, total: true, currency: true, gstPercentage: true, shippingCost: true },
    });
    if (selected.length === 0) {
      throw new BadRequestException('None of the selected lines are still awaiting hand-off to Finance.');
    }

    const groups = new Map<string, { vendorName: string; vendorContact: string | null; currency: string; subtotal: number; gstRate: number; gstAmount: number; shipping: number; amount: number; allocationIds: string[] }>();
    for (const a of selected) {
      const currency = (a.currency || 'INR').toUpperCase();
      const key = `${a.vendorName}||${currency}`;
      let g = groups.get(key);
      if (!g) {
        g = { vendorName: a.vendorName, vendorContact: a.vendorContact ?? null, currency, subtotal: 0, gstRate: 0, gstAmount: 0, shipping: 0, amount: 0, allocationIds: [] };
        groups.set(key, g);
      }
      const line = a.total != null ? Number(a.total) : (Number(a.allocatedQty) || 0) * (Number(a.unitPrice) || 0);
      g.subtotal += line;
      g.gstRate = Math.max(g.gstRate, Number(a.gstPercentage || 0));
      // Per-vendor shipping, charged once — same max rule as the GST rate.
      g.shipping = Math.max(g.shipping, Number(a.shippingCost || 0));
      if (g.vendorContact == null && a.vendorContact) g.vendorContact = a.vendorContact;
      g.allocationIds.push(a.id);
    }
    // GST-inclusive per-vendor amount (subtotal + round(subtotal × rate/100)).
    for (const g of groups.values()) {
      g.subtotal = Math.round(g.subtotal * 100) / 100;
      g.gstAmount = Math.round((g.subtotal * g.gstRate) / 100 * 100) / 100;
      g.shipping = Math.round(g.shipping * 100) / 100;
      // Shipping goes on after GST, untaxed (owner, 27 Oct).
      g.amount = Math.round((g.subtotal + g.gstAmount + g.shipping) * 100) / 100;
    }

    for (const [key, g] of groups) {
      const pay = opts.perVendorByKey?.get(key)
        ?? opts.perVendorByName?.get(g.vendorName)
        ?? { paymentMethod: opts.paymentMethod ?? null, paymentMethodNotes: opts.paymentMethodNotes ?? null };
      // Join this vendor's existing still-pending checkout if there is one;
      // otherwise open a new order for just the selected lines.
      const prior = await tx.vendorOrder.findFirst({
        where: { indentId, vendorName: g.vendorName, currency: g.currency, status: 'AWAITING_PAYMENT' },
        select: { id: true, amount: true, vendorContact: true, paymentMethod: true, paymentMethodNotes: true },
      });
      if (prior) {
        // Link first, then re-derive the money from EVERY allocation now on the
        // order — the prior batch's plus this one's.
        //
        // This branch used to do `amount: Number(prior.amount) + g.amount` and
        // leave `gstPercentage` / `gstAmount` at the first batch's values. So a
        // second send to the same vendor grew `amount` while `gstAmount` stood
        // still, breaking the invariant every receipt and reconciliation reads
        // (`amount === subtotal + gstAmount`) and understating the tax on the
        // combined order. Recomputing from the linked rows is also
        // self-healing: an order that already drifted is corrected the next
        // time anything is appended to it.
        await tx.vendorAllocation.updateMany({ where: { id: { in: g.allocationIds } }, data: { vendorOrderId: prior.id } });
        const linked = await tx.vendorAllocation.findMany({
          where: { vendorOrderId: prior.id },
          select: { allocatedQty: true, unitPrice: true, total: true, gstPercentage: true, shippingCost: true },
        });
        let subtotal = 0;
        let gstRate = 0;
        let shipping = 0;
        for (const a of linked) {
          subtotal += a.total != null ? Number(a.total) : (Number(a.allocatedQty) || 0) * (Number(a.unitPrice) || 0);
          gstRate = Math.max(gstRate, Number(a.gstPercentage || 0));
          shipping = Math.max(shipping, Number(a.shippingCost || 0));
        }
        subtotal = Math.round(subtotal * 100) / 100;
        const gstAmount = Math.round((subtotal * gstRate) / 100 * 100) / 100;
        shipping = (await this.shippingAlreadyCharged(tx, indentId, g.vendorName, g.currency, prior.id)) ? 0 : Math.round(shipping * 100) / 100;
        await tx.vendorOrder.update({
          where: { id: prior.id },
          data: {
            amount: Math.round((subtotal + gstAmount + shipping) * 100) / 100,
            gstPercentage: gstRate || null,
            gstAmount,
            shippingAmount: shipping,
            vendorContact: prior.vendorContact ?? g.vendorContact,
            quotationId: quotation?.id ?? null,
            paymentMethod: prior.paymentMethod ?? pay.paymentMethod,
            paymentMethodNotes: prior.paymentMethodNotes ?? pay.paymentMethodNotes,
            paymentHandoffById: opts.handoffById ?? null,
            paymentHandoffAt: now,
          },
        });
      } else {
        // A later batch for a vendor whose shipping an earlier order already
        // carries does not charge it again — shipping is once per vendor.
        const shipping = (await this.shippingAlreadyCharged(tx, indentId, g.vendorName, g.currency)) ? 0 : g.shipping;
        const created = await tx.vendorOrder.create({
          data: {
            indentId,
            quotationId: quotation?.id ?? null,
            vendorName: g.vendorName,
            vendorContact: g.vendorContact,
            amount: Math.round((g.amount - g.shipping + shipping) * 100) / 100,
            gstPercentage: g.gstRate || null,
            gstAmount: g.gstAmount,
            shippingAmount: shipping,
            currency: g.currency,
            status: 'AWAITING_PAYMENT',
            paymentMethod: pay.paymentMethod,
            paymentMethodNotes: pay.paymentMethodNotes,
            paymentHandoffById: opts.handoffById ?? null,
            paymentHandoffAt: now,
          },
          select: { id: true },
        });
        await tx.vendorAllocation.updateMany({ where: { id: { in: g.allocationIds } }, data: { vendorOrderId: created.id } });
      }
    }
  }

  /** Whether another live order for this vendor on this indent already carries its shipping. */
  private async shippingAlreadyCharged(tx: any, indentId: string, vendorName: string, currency: string, exceptId?: string): Promise<boolean> {
    const other = await tx.vendorOrder.findFirst({
      where: {
        indentId, vendorName, currency, status: { not: 'CANCELLED' }, shippingAmount: { gt: 0 },
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    return !!other;
  }

  /**
   * Split a STRICT subset of a vendor order's line allocations off into a NEW
   * sibling order (same vendor), so finance/procurement can pay or place just
   * those lines while the rest of the order stays where it is — the per-item,
   * "do some now, the rest later" primitive. Multiple orders per vendor are
   * allowed (no uniqueness constraint), so the sibling is a first-class order.
   *
   * The child inherits the money history the split-off lines already share with
   * the parent: payment METHOD + handoff always, and the payment RESULT (txn /
   * receipt / paidById / paidAt) when the parent is already PAID — because those
   * lines were genuinely paid under that same transaction. Refund state resets
   * (a fresh order owes nothing yet) and ordering / ETA / tracking stay blank
   * (the caller advances the child next). Amount on BOTH orders is recomputed
   * from their own lines so the books always foot.
   *
   * Caller contract: `allocIds` must be a NON-EMPTY, STRICT subset of this
   * order's lines. Splitting off zero or all lines throws — those are "act on
   * the order in place" cases the caller handles without a split. Returns the
   * new child order's id.
   */
  private async splitVendorOrderTx(
    tx: any,
    orderId: string,
    allocIds: string[],
  ): Promise<string> {
    const order = await tx.vendorOrder.findUnique({ where: { id: orderId } });
    if (!order) throw new NotFoundException('Vendor order not found.');

    const lineAmt = (a: any) =>
      a.total != null ? Number(a.total) : (Number(a.allocatedQty) || 0) * (Number(a.unitPrice) || 0);

    // Lines moving to the child — scoped to THIS order so a stale or foreign id
    // can never drag another order's allocation along.
    const moving = await tx.vendorAllocation.findMany({
      where: { id: { in: allocIds }, vendorOrderId: orderId },
      select: { id: true, total: true, allocatedQty: true, unitPrice: true },
    });
    if (moving.length === 0) throw new BadRequestException('None of the selected lines belong to this order.');

    const movingIds = moving.map((m: any) => m.id);
    const remaining = await tx.vendorAllocation.findMany({
      where: { vendorOrderId: orderId, id: { notIn: movingIds } },
      select: { total: true, allocatedQty: true, unitPrice: true },
    });
    if (remaining.length === 0) {
      // Nothing left behind = not a split. The caller should advance the order
      // in place instead of cloning it into an identical, empty-parent pair.
      throw new BadRequestException('Selection covers the whole order — advance it directly instead of splitting.');
    }

    // Split the money GST-INCLUSIVE on both sides.
    //
    // `lineAmt` is a pre-GST line total, and this used to write those sums
    // straight onto `amount` for the child and the parent while never touching
    // `gstPercentage` / `gstAmount`. A per-line pay or mark-ordered therefore
    // dropped the tax off BOTH halves: the child carried no GST fields at all
    // and the parent's stale `gstAmount` no longer matched its shrunken
    // `amount`. Applying the parent's rate to each side keeps
    // `amount === subtotal + gstAmount` true for both, which is what receipts
    // and reconciliation read.
    //
    // Splitting the rounded tax rather than pro-rating the parent's stored
    // `gstAmount` can differ from it by a cent; recomputing from the rate is
    // the same thing materialisation does, so the two paths agree.
    const gstRate = Number(order.gstPercentage || 0);
    const round2 = (n: number) => Math.round(n * 100) / 100;
    const gstOn = (subtotal: number) => round2((subtotal * gstRate) / 100);

    const movedSubtotal = round2(moving.reduce((s: number, a: any) => s + lineAmt(a), 0));
    const remainingSubtotal = round2(remaining.reduce((s: number, a: any) => s + lineAmt(a), 0));
    const movedGst = gstOn(movedSubtotal);
    const remainingGst = gstOn(remainingSubtotal);
    // Shipping stays with the original order; the split-off lines carry none,
    // so it is never paid twice.
    const movedAmount = round2(movedSubtotal + movedGst);
    const remainingAmount = round2(remainingSubtotal + remainingGst + Number(order.shippingAmount || 0));

    const child = await tx.vendorOrder.create({
      data: {
        indentId: order.indentId,
        quotationId: order.quotationId ?? null,
        vendorName: order.vendorName,
        vendorContact: order.vendorContact,
        amount: movedAmount,
        gstPercentage: order.gstPercentage,
        gstAmount: movedGst,
        currency: order.currency,
        status: order.status, // same lifecycle point; the caller advances the child next
        // Money history the split-off lines already share with the parent. When
        // the parent is still AWAITING_PAYMENT these result fields are null, so
        // the child correctly starts unpaid; when it's PAID the child carries the
        // real txn/receipt so it never looks paid-without-proof.
        paymentMethod: order.paymentMethod,
        paymentMethodNotes: order.paymentMethodNotes,
        paymentHandoffById: order.paymentHandoffById,
        paymentHandoffAt: order.paymentHandoffAt,
        paymentTransactionId: order.paymentTransactionId,
        paymentReceiptPath: order.paymentReceiptPath,
        paidById: order.paidById,
        paidAt: order.paidAt,
      },
      select: { id: true },
    });

    await tx.vendorAllocation.updateMany({ where: { id: { in: movingIds } }, data: { vendorOrderId: child.id } });
    await tx.vendorOrder.update({
      where: { id: orderId },
      data: { amount: remainingAmount, gstAmount: remainingGst },
    });

    return child.id;
  }

  /**
   * Resolve which vendor order a per-vendor money action (mark-paid /
   * mark-ordered) should act on, given an optional line selection.
   *
   *   - no selection (or one covering EVERY line) → the order itself: the
   *     whole-order path, byte-for-byte today's behavior. This is the safety
   *     invariant — "select all" must never split.
   *   - a NON-EMPTY STRICT subset → peeled into a sibling order via
   *     splitVendorOrderTx; that child's id is returned so the caller advances
   *     just those lines while the unselected ones stay put.
   *
   * Throws if the selection names no line belonging to this order (a stale or
   * foreign id list). MUST run inside the caller's $transaction so the split +
   * the advance commit atomically.
   */
  private async resolveSubsetTargetTx(
    tx: any,
    orderId: string,
    allocationIds?: string[],
  ): Promise<string> {
    if (!allocationIds || allocationIds.length === 0) return orderId;
    const lines = await tx.vendorAllocation.findMany({
      where: { vendorOrderId: orderId },
      select: { id: true },
    });
    const lineIds = new Set(lines.map((l: any) => l.id));
    const selected = allocationIds.filter((a) => lineIds.has(a));
    if (selected.length === 0) {
      throw new BadRequestException('None of the selected lines belong to this order.');
    }
    // Whole-order selection → act in place (no pointless identical clone).
    if (selected.length >= lineIds.size) return orderId;
    // Strict subset → peel those lines into a sibling and act on that one.
    return this.splitVendorOrderTx(tx, orderId, selected);
  }

  /**
   * True when the indent still has firm-quote lines that haven't been handed to
   * Finance — allocations on the active (DRAFT/SUBMITTED) quotation with no
   * vendorOrderId. Subset send-to-finance leaves the UN-selected lines exactly
   * like this on purpose ("the rest wait"), and while ANY remain the indent must
   * NOT roll forward past AWAITING_PAYMENT: paying / ordering / receiving every
   * SENT order can't complete an indent that still has un-sent work.
   *
   * Today's "send all" links every line on hand-off, so this is ALWAYS false for
   * a fully-sent indent — the rollup guards below are therefore a strict no-op
   * for every existing flow (zero regression), and only bite once a partial send
   * deliberately holds lines back.
   */
  private async hasUnsentLinesTx(tx: any, indentId: string): Promise<boolean> {
    const n = await tx.vendorAllocation.count({
      where: {
        indentId,
        vendorOrderId: null,
        quotation: { status: { in: ['DRAFT', 'SUBMITTED'] } },
      },
    });
    return n > 0;
  }

  /**
   * Central indent-status rollup. Derives the parent indent's lifecycle status
   * from its non-cancelled vendor orders and advances it FORWARD ONLY — it never
   * drags an indent backward (so it can't yank an ORDERED indent back to
   * PAYMENT_DONE) and only ever touches indents inside the procurement band.
   *
   * Before this existed, `markVendorOrderPaid` and `updateVendorOrderOrdering`
   * each hand-rolled an `active.every(...)` check for their ONE forward step,
   * while `updateVendorOrderStatus` (the per-row Status dropdown) rolled up
   * NOTHING — so marking the last order RECEIVED left the indent stuck, and
   * cancelling every vendor order stranded the indent in a live state (B1/B2/B5).
   * Those two rich flows keep their own logic (they layer on payment summaries,
   * ETAs and tailored notifications); this helper is the single rollup for every
   * other vendor-order mutation.
   *
   * Mapping (active = vendor orders with status !== CANCELLED):
   *   - orders exist but ALL cancelled               → CANCELLED (unless already RECEIVED)
   *   - active.every(RECEIVED)                        → RECEIVED
   *   - active.some(RECEIVED) (mixed)                 → PARTIALLY_RECEIVED
   *   - active.every(∈ IN_TRANSIT,RECEIVED)           → IN_TRANSIT
   *   - active.every(∈ ORDERED,IN_TRANSIT,RECEIVED)   → ORDERED
   *   - active.every(∈ PAID,ORDERED,IN_TRANSIT,RECEIVED) → PAYMENT_DONE
   *   - else                                          → no change
   *
   * Idempotent + race-safe: the write is an updateMany guarded on the expected
   * current status, so two concurrent clicks can't double-advance. Writes a
   * single IndentStatusLog (which drives the timeline label + done/cancel
   * markers); the calling mutation already writes its own per-vendor audit entry.
   */
  private async recomputeIndentStatus(
    tx: any,
    indentId: string,
    actorId: string,
  ): Promise<{ changed: boolean; from: IndentStatus; to: IndentStatus | null }> {
    const indent = await tx.indent.findUnique({
      where: { id: indentId },
      select: { id: true, status: true, vendorName: true },
    });
    if (!indent) return { changed: false, from: 'PENDING' as IndentStatus, to: null };
    const current = indent.status as IndentStatus;

    const orders = await tx.vendorOrder.findMany({
      where: { indentId },
      select: {
        status: true,
        expectedDeliveryDate: true,
        expectedDeliveryHasTime: true,
        // Per-line ETAs refine the order ETA — once procurement sets a date on
        // an individual line, that line governs its own arrival.
        allocations: { select: { expectedDeliveryDate: true, expectedDeliveryHasTime: true } },
      },
    });

    // Pure, unit-tested decision (forward-only; CANCELLED handled too).
    const target = deriveIndentRollupTarget(current, orders.map((o: any) => o.status));
    if (!target) return { changed: false, from: current, to: null };

    // Subset send-to-finance: hold the rollup at AWAITING_PAYMENT while any
    // firm-quote line is still un-sent — receiving/ordering the SENT orders
    // can't advance an indent that still has work waiting for Finance. CANCELLED
    // is exempt (cancelling the sent orders stays valid). No-op when fully sent.
    if (target !== IndentStatus.CANCELLED && (await this.hasUnsentLinesTx(tx, indentId))) {
      return { changed: false, from: current, to: null };
    }

    const active = orders.filter((o: any) => o.status !== VendorOrderStatus.CANCELLED);

    // --- CANCELLED is terminal and lives outside the forward rank. ---
    if (target === IndentStatus.CANCELLED) {
      const res = await tx.indent.updateMany({
        where: { id: indentId, status: current },
        data: {
          status: IndentStatus.CANCELLED,
          currentHolder: STATUS_HOLDERS.CANCELLED,
          holderSince: new Date(),
        },
      });
      if (res.count !== 1) return { changed: false, from: current, to: null };
      await tx.indentStatusLog.create({
        data: { indentId, fromStatus: current as any, toStatus: 'CANCELLED' as any, changedById: actorId, notes: 'All vendor orders cancelled' },
      });
      return { changed: true, from: current, to: IndentStatus.CANCELLED };
    }

    // The indent's expectedDeliveryDate is the MAX effective ETA across active
    // vendor orders (the slowest leg governs "everything's arrived"). An order's
    // effective ETA is the MAX of its per-line ETAs when any are set, else the
    // order-level ETA from mark-ordered — so a per-line date set on the
    // shipment tracker flows up to the headline indent date.
    let maxEta: Date | null = null;
    let maxHasTime = false;
    for (const o of active) {
      let oEta: Date | null = null;
      let oHasTime = false;
      for (const a of (o.allocations ?? [])) {
        if (a.expectedDeliveryDate == null) continue;
        const d = a.expectedDeliveryDate as Date;
        if (!oEta || d.getTime() > oEta.getTime()) { oEta = d; oHasTime = !!a.expectedDeliveryHasTime; }
      }
      if (oEta == null && o.expectedDeliveryDate != null) { oEta = o.expectedDeliveryDate as Date; oHasTime = !!o.expectedDeliveryHasTime; }
      if (oEta == null) continue;
      if (!maxEta || oEta.getTime() > maxEta.getTime()) { maxEta = oEta; maxHasTime = oHasTime; }
    }

    const data: any = {
      status: target,
      currentHolder: STATUS_HOLDERS[target] ?? null,
      holderSince: new Date(),
    };
    if (target === IndentStatus.ORDERED && indent.vendorName) {
      data.currentHolder = `Vendor: ${indent.vendorName}`;
    }
    if (target === IndentStatus.RECEIVED) {
      data.actualDeliveryDate = new Date();
    }
    if (maxEta && (target === IndentStatus.ORDERED || target === IndentStatus.IN_TRANSIT)) {
      data.expectedDeliveryDate = maxEta;
      data.expectedDeliveryHasTime = maxHasTime;
    }

    const res = await tx.indent.updateMany({ where: { id: indentId, status: current }, data });
    if (res.count !== 1) return { changed: false, from: current, to: null };
    await tx.indentStatusLog.create({
      data: { indentId, fromStatus: current as any, toStatus: target as any, changedById: actorId },
    });
    return { changed: true, from: current, to: target };
  }

  /**
   * Advance the lifecycle status of a SINGLE vendor order — the per-row
   * "Status" column on the BOM table. Each vendor order moves on its own clock
   * (one vendor RECEIVED while another is still IN_TRANSIT). Validates the
   * transition and writes an audit entry naming the vendor + the move.
   */
  async updateVendorOrderStatus(
    currentUser: AuthenticatedUser,
    indentId: string,
    orderId: string,
    status: string,
  ) {
    const next = (status || '').trim().toUpperCase() as VendorOrderStatus;
    const VALID: VendorOrderStatus[] = ['AWAITING_PAYMENT', 'PAID', 'ORDERED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED'];
    if (!VALID.includes(next)) {
      throw new BadRequestException(`Invalid vendor-order status "${status}". Use one of: ${VALID.join(', ')}.`);
    }
    const order = await this.prisma.vendorOrder.findFirst({
      where: { id: orderId, indentId },
      select: { id: true, status: true, vendorName: true, amount: true, refundStatus: true },
    });
    if (!order) throw new NotFoundException('Vendor order not found on this indent.');
    const from = order.status;
    if (from === next) return this.prisma.vendorOrder.findUnique({ where: { id: orderId } });
    // IN_TRANSIT / RECEIVED are no longer set by hand on the order — they're
    // DERIVED from the per-line shipment stages (the single source of truth),
    // so this dropdown can never drift out of sync with what each line shows.
    // Move the shipment on the per-line tracker instead.
    if (next === 'IN_TRANSIT' || next === 'RECEIVED') {
      throw new BadRequestException(
        `${order.vendorName}'s shipment status is derived from its line items now — mark each line In transit / Customs / Reached on the shipment tracker, and the order rolls up automatically.`,
      );
    }
    // PAID is owned EXCLUSIVELY by the Finance mark-paid flow (markVendorOrderPaid),
    // which captures the transaction id + receipt AND runs the tech/CEO approval
    // gates. This per-row dropdown ran NONE of those, so letting it stamp PAID was
    // a double bypass: a ≥₹20k indent could roll up to PAYMENT_DONE with no proof
    // and no CEO sign-off, and PROCUREMENT (not just FINANCE — see the controller
    // @Roles) could trigger it. Bounce it to the proper flow, exactly like the
    // derived shipment stages above. (PAID stays a valid *current* state — a
    // vendor order still moves PAID → ORDERED etc.; you just can't ARRIVE at PAID
    // from this dropdown.)
    if (next === 'PAID') {
      throw new BadRequestException(
        `${order.vendorName}'s payment is recorded in Finance → Mark paid, which captures the transaction id + receipt and runs the approval checks. Pay it there, not from this dropdown.`,
      );
    }
    const TRANSITIONS: Record<VendorOrderStatus, VendorOrderStatus[]> = {
      // Placement + cancellation transitions only. PAID is entered ONLY via the
      // Finance mark-paid flow (bounced above), and the physical shipment leg
      // (IN_TRANSIT → RECEIVED) is owned by the per-line shipment tracker.
      AWAITING_PAYMENT: ['CANCELLED'],
      PAID: ['ORDERED', 'CANCELLED', 'AWAITING_PAYMENT'],
      ORDERED: ['CANCELLED'],
      IN_TRANSIT: ['CANCELLED'],
      RECEIVED: [],
      CANCELLED: [],
    };
    if (!TRANSITIONS[from].includes(next)) {
      throw new BadRequestException(
        `Can't move ${order.vendorName} from ${from} to ${next}. Allowed next: ${TRANSITIONS[from].join(', ') || 'none (terminal)'}.`,
      );
    }
    // Undoing a payment ("the bank reversed it, pay again") is Finance's call —
    // the payment itself is Finance-only, and Procurement could undo it here.
    // The old transaction id and receipt are cleared so the next mark-paid
    // starts clean instead of looking already done.
    const unpaying = from === 'PAID' && next === 'AWAITING_PAYMENT';
    if (unpaying && currentUser.role !== UserRole.FINANCE && currentUser.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException(`Only Finance can undo ${order.vendorName}'s payment.`);
    }
    // Money already went out to this vendor: cancelling must leave a refund to
    // chase. It used to write the status alone, with refundStatus left NONE,
    // so both refund screens then refused the order and the money was untracked.
    const paidAlready = ['PAID', 'ORDERED', 'IN_TRANSIT'].includes(from);
    const refundSeed = next === 'CANCELLED' && paidAlready && order.refundStatus === 'NONE'
      ? { refundStatus: 'PENDING' as const, refundExpectedAmount: Number(order.amount), refundUpdatedById: currentUser.id, refundUpdatedAt: new Date() }
      : {};
    const unpaidReset = unpaying
      ? { paymentTransactionId: null, paymentReceiptPath: null, paidAt: null, paidById: null }
      : {};
    return this.prisma.$transaction(async (tx) => {
      // Conditional on the status read above: a mark-paid landing in between
      // must not be overwritten by a CANCELLED computed from the old state.
      const claim = await tx.vendorOrder.updateMany({
        where: { id: orderId, status: from },
        data: { status: next, ...refundSeed, ...unpaidReset },
      });
      if (claim.count !== 1) {
        throw new ConflictException(`${order.vendorName}'s order was just changed by someone else — refresh and try again.`);
      }
      const u = await tx.vendorOrder.findUnique({ where: { id: orderId } });
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId, 'VENDOR_ORDER_STATUS', currentUser.id,
        `${order.vendorName}: ${from} → ${next}`,
      );
      // Roll the parent indent up from its vendor orders. This per-row dropdown
      // previously rolled up NOTHING (B1/B2/B5): marking the last order RECEIVED
      // left the indent stuck, and cancelling every order stranded it in a live
      // state. The central helper advances PAYMENT_DONE / ORDERED / IN_TRANSIT /
      // PARTIALLY_RECEIVED / RECEIVED (forward-only) and flips the indent to
      // CANCELLED once no active vendor order remains.
      await this.recomputeIndentStatus(tx, indentId, currentUser.id);
      return u;
    });
  }

  /**
   * Mark the physical shipment stage (and optionally the ETA) of a SINGLE line
   * item on a placed vendor order — the per-line tracker that replaced the
   * order-level IN_TRANSIT/RECEIVED dropdown and the old free-text dispatch
   * status. Each line moves on its own clock: a vendor can ship one item, hold
   * another at customs, and deliver a third, all under the same order.
   *
   * Stage is forward-only (IN_TRANSIT → CUSTOMS → REACHED), with CUSTOMS optional
   * ("mark when needed") — a line can jump straight to REACHED. The stage is the
   * single source of truth: the parent VendorOrder.status is re-derived from all
   * its lines (some shipped → IN_TRANSIT, all REACHED → RECEIVED) and the indent
   * rolls up from there, so the three axes can never disagree.
   *
   * Procurement / SUPER_ADMIN only (enforced at the controller). The parent
   * order must be placed (ORDERED+) — you can't track a shipment that hasn't
   * been ordered.
   */
  async updateAllocationShipment(
    currentUser: AuthenticatedUser,
    indentId: string,
    allocId: string,
    body: { stage?: string; expectedDeliveryDate?: string | null; expectedDeliveryHasTime?: boolean },
  ) {
    const alloc = await this.prisma.vendorAllocation.findFirst({
      where: { id: allocId, indentId },
      select: {
        id: true,
        vendorName: true,
        shipmentStage: true,
        vendorOrderId: true,
        actualDeliveryDate: true,
        indentItem: { select: { name: true } },
      },
    });
    if (!alloc) throw new NotFoundException('Line item not found on this indent.');
    if (!alloc.vendorOrderId) {
      throw new BadRequestException('This line has no vendor order yet — place the order before tracking its shipment.');
    }

    const order = await this.prisma.vendorOrder.findUnique({
      where: { id: alloc.vendorOrderId },
      select: { id: true, status: true, vendorName: true },
    });
    if (!order) throw new NotFoundException('Vendor order not found for this line.');
    const TRACKABLE: VendorOrderStatus[] = [VendorOrderStatus.ORDERED, VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED];
    if (!TRACKABLE.includes(order.status)) {
      throw new BadRequestException(
        `Can't track shipment — ${order.vendorName}'s order is ${order.status}. An order has to be placed (ORDERED) first.`,
      );
    }

    // --- Validate the stage (forward-only; CUSTOMS optional) ---------------
    const next = (body.stage || '').trim().toUpperCase() as ShipmentStage;
    if (!(next in SHIPMENT_STAGE_RANK)) {
      throw new BadRequestException(`Invalid shipment stage "${body.stage}". Use one of: IN_TRANSIT, CUSTOMS, REACHED.`);
    }
    const fromStage = alloc.shipmentStage;
    const curRank = fromStage ? SHIPMENT_STAGE_RANK[fromStage] : 0;
    const nextRank = SHIPMENT_STAGE_RANK[next];
    // Already shelved by inventory — its arrival is locked.
    if (alloc.actualDeliveryDate) {
      throw new BadRequestException(`${alloc.indentItem.name} has already been received into inventory — its shipment stage is locked.`);
    }
    if (nextRank < curRank) {
      throw new BadRequestException(
        `Can't move ${alloc.indentItem.name} back from ${fromStage} to ${next}. Shipment stages only move forward.`,
      );
    }

    // --- Validate the ETA if supplied --------------------------------------
    let eta: Date | undefined;
    let etaHasTime = false;
    const etaProvided = body.expectedDeliveryDate != null && body.expectedDeliveryDate !== '';
    if (etaProvided) {
      eta = new Date(body.expectedDeliveryDate as string);
      if (!Number.isFinite(eta.getTime())) {
        throw new BadRequestException('expectedDeliveryDate is not a valid date.');
      }
      // Today is allowed; only an earlier IST day is "the past".
      if (isBeforeTodayIST(eta)) {
        throw new BadRequestException('expectedDeliveryDate cannot be in the past.');
      }
      etaHasTime = body.expectedDeliveryHasTime === true;
    }

    // No-op guard: same stage AND no new ETA → nothing to do.
    if (next === fromStage && !etaProvided) {
      return this.prisma.vendorAllocation.findUnique({ where: { id: allocId } });
    }

    return this.prisma.$transaction(async (tx) => {
      // 1) Move the line.
      await tx.vendorAllocation.update({
        where: { id: allocId },
        data: {
          shipmentStage: next,
          ...(etaProvided ? { expectedDeliveryDate: eta, expectedDeliveryHasTime: etaHasTime } : {}),
        },
      });

      // 2) Re-derive the parent vendor order from ALL its lines' stages.
      const sibs = await tx.vendorAllocation.findMany({
        where: { vendorOrderId: order.id },
        select: { shipmentStage: true },
      });
      const orderTarget = deriveVendorOrderShipmentStatus(order.status, sibs.map((s) => s.shipmentStage));
      if (orderTarget) {
        const orderData: any = { status: orderTarget };
        // All lines reached → the order has physically arrived (procurement's
        // cycle ends here; inventory shelving still stamps the per-line
        // actualDeliveryDate downstream).
        if (orderTarget === VendorOrderStatus.RECEIVED) orderData.actualDeliveryDate = new Date();
        await tx.vendorOrder.updateMany({ where: { id: order.id, status: order.status }, data: orderData });
      }

      // 3) Audit the line move.
      const fmt = (d: Date) => fmtDateIST(d);
      const bits = [`${alloc.vendorName} · ${alloc.indentItem.name}`, `${fromStage ?? 'ordered'} → ${next}`];
      if (etaProvided && eta) bits.push(`ETA ${fmt(eta)}`);
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId, 'VENDOR_LINE_SHIPMENT', currentUser.id, bits.join(' · '),
      );

      // 4) Roll the indent up (status + line-aware ETA) from the vendor orders.
      await this.recomputeIndentStatus(tx, indentId, currentUser.id);

      // 5) Tell the requester + responsible persons — they track arrival.
      const indent = await tx.indent.findUnique({
        where: { id: indentId },
        select: { serialNo: true, createdById: true, responsiblePersons: { select: { userId: true } } },
      });
      if (indent) {
        const recipients = new Set<string>([indent.createdById, ...indent.responsiblePersons.map((rp) => rp.userId)]);
        recipients.delete(currentUser.id);
        if (recipients.size > 0) {
          const STAGE_LABEL: Record<ShipmentStage, string> = {
            IN_TRANSIT: 'is on its way',
            CUSTOMS: 'has reached customs',
            REACHED: 'has arrived',
          };
          await this.notificationsService.createManyNotifications(
            [...recipients].map((userId) => ({
              userId,
              type: 'INFO' as const,
              title: `Shipment update — ${indent.serialNo}`,
              message: `Your ${alloc.indentItem.name} from ${alloc.vendorName} ${STAGE_LABEL[next]}${etaProvided && eta ? ` — expected ${fmt(eta)}` : ''}.`,
              relatedEntityId: indentId,
              relatedEntityType: 'INDENT' as const,
            })),
            tx,
          );
        }
      }

      return tx.vendorAllocation.findUnique({ where: { id: allocId } });
    });
  }

  /**
   * Procurement pulls a quoted indent back to QUOTATION_IN_PROGRESS so they can
   * re-quote when a vendor's stock ran out during the approval/payment gap.
   *
   * Reachable from READY_FOR_PAYMENT *and* AWAITING_PAYMENT — i.e. even after the
   * handoff to Finance, as long as payment hasn't actually been made. Hard stop
   * at PAYMENT_DONE and beyond: once money has moved, re-quoting is no longer a
   * status change. Procurement-only (enforced at the controller via @Roles).
   *
   * Clears the payment-handoff metadata stamped by sendToFinance so the next
   * send-to-finance starts clean, and (if pulled back out of Finance's queue)
   * warns Finance the payment is on hold.
   */
  async reopenQuotation(
    currentUser: AuthenticatedUser,
    id: string,
    body: { reason?: string },
  ) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: { id: true, serialNo: true, status: true, currency: true, grandTotal: true, paymentAssigneeId: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    const REOPENABLE = ['READY_FOR_PAYMENT', 'AWAITING_PAYMENT'];
    if (!REOPENABLE.includes(indent.status)) {
      const why =
        indent.status === 'PAYMENT_DONE'
          ? 'payment is already done — re-quoting is no longer possible'
          : `current status is ${indent.status}`;
      throw new BadRequestException(
        `Cannot reopen ${indent.serialNo} for re-quoting — ${why}. Re-quoting is only allowed before payment (from READY_FOR_PAYMENT or AWAITING_PAYMENT).`,
      );
    }

    const fromStatus = indent.status;
    const reason = (body?.reason ?? '').trim() || null;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // An indent split across vendors stays AWAITING_PAYMENT until the LAST
      // vendor is paid, so "before payment" by indent status does not mean no
      // money has gone out. Re-quoting rebuilds every vendor's order: a vendor
      // already paid came back as a fresh order awaiting payment, and Finance
      // paid them a second time. Checked inside the transaction so a mark-paid
      // landing now is seen.
      const paid = await tx.vendorOrder.findMany({
        where: { indentId: id, status: { in: ['PAID', 'ORDERED', 'IN_TRANSIT', 'RECEIVED'] } },
        select: { vendorName: true },
      });
      if (paid.length > 0) {
        throw new BadRequestException(
          `Cannot reopen ${indent.serialNo} for re-quoting — ${paid.map((v) => v.vendorName).join(', ')} ` +
            `${paid.length === 1 ? 'has' : 'have'} already been paid. Cancel that vendor's order (with its refund) first, or raise a new indent for the change.`,
        );
      }
      // Atomic claim — guards against a finance user marking paid (from
      // AWAITING_PAYMENT) in the same instant procurement reopens. Only one wins.
      const claim = await tx.indent.updateMany({
        where: { id, status: { in: REOPENABLE as IndentStatus[] } },
        data: {
          status: 'QUOTATION_IN_PROGRESS',
          currentHolder: STATUS_HOLDERS.QUOTATION_IN_PROGRESS,
          holderSince: now,
          // Wipe the handoff metadata so the next sendToFinance starts fresh.
          paymentMethod: null,
          paymentMethodNotes: null,
          paymentHandoffById: null,
          paymentHandoffAt: null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `${indent.serialNo} was just acted on by someone else — refresh and try again.`,
        );
      }
      await tx.indentStatusLog.create({
        data: {
          indentId: id,
          fromStatus,
          toStatus: 'QUOTATION_IN_PROGRESS',
          changedById: currentUser.id,
          notes: reason ? `Reopened for re-quoting: ${reason}` : 'Reopened for re-quoting',
        },
      });
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'REOPENED_FOR_REQUOTE', currentUser.id,
        reason || 'Vendor stock unavailable — re-quoting',
      );
    });

    // Pulled back out of Finance's payment queue → tell Finance to hold, so they
    // don't pay against a quote procurement is about to replace.
    if (fromStatus === 'AWAITING_PAYMENT') {
      const finance = await this.prisma.user.findMany({
        where: { role: 'FINANCE' as any, isActive: true },
        select: { id: true },
      });
      // ...and the Associate Finance user it was assigned to, who was about to pay it.
      if (indent.paymentAssigneeId && !finance.some((f) => f.id === indent.paymentAssigneeId)) {
        finance.push({ id: indent.paymentAssigneeId });
      }
      try {
        await this.notificationsService.createManyNotifications(
          finance.map((f: { id: string }) => ({
            userId: f.id,
            type: 'WARNING' as const,
            title: `Hold payment — ${indent.serialNo}`,
            message: `${currentUser.name} pulled ${indent.serialNo} back to get fresh pricing${reason ? ` (${reason})` : ''}. Please don't pay it until it's sent over again.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
        );
      } catch (err) {
        console.error(`[Indents.reopenQuotation] notify finance failed for ${indent.serialNo}:`, err);
      }
    }

    return this.prisma.indent.findUnique({ where: { id } });
  }

  /**
   * Finance marks an indent as paid. Requires status=AWAITING_PAYMENT, a non-empty
   * transactionId, and accepts an optional receipt screenshot/PDF.
   */
  async markPaid(
    currentUser: AuthenticatedUser,
    id: string,
    body: { transactionId?: string; notes?: string },
    /**
     * Every uploaded proof. A payment can have several — a transfer split
     * across two tranches, a bank confirmation plus the vendor's invoice — and
     * before this they had nowhere to go but the one path column.
     */
    receipts?: Express.Multer.File[],
  ) {
    const receiptPath = receipts?.[0]?.path;
    if (!body.transactionId || !body.transactionId.trim()) {
      throw new BadRequestException('A transaction ID is required.');
    }
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      include: {
        createdBy: { select: SAFE_USER_SELECT },
        responsiblePersons: true,
        vendorOrders: { select: { id: true, status: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    // Associate Finance may pay only what Finance assigned to it.
    this.assertMayPay(currentUser, indent);
    if (indent.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException(`Cannot mark paid — indent is currently ${indent.status}, expected AWAITING_PAYMENT.`);
    }
    // This indent-level shortcut only applies to legacy indents that never went
    // through per-vendor-order checkout. Once procurement has raised vendor
    // orders, payment MUST flow through markVendorOrderPaid so each order keeps
    // its own txn id + receipt and the indent rolls up to PAYMENT_DONE only when
    // the LAST order clears. Force-flipping the indent here would strand those
    // orders in AWAITING_PAYMENT. The Finance UI already hides this control when
    // vendor orders exist (FinanceIndentsPage) — this is the matching server guard.
    const openVendorOrders = indent.vendorOrders.filter((o) => o.status !== 'CANCELLED');
    if (openVendorOrders.length > 0) {
      throw new BadRequestException(
        `${indent.serialNo} has ${openVendorOrders.length} vendor order${openVendorOrders.length === 1 ? '' : 's'} — pay each one individually so every payment keeps its own transaction ID and receipt. This one-shot "mark paid" is only for older indents raised before per-vendor checkout.`,
      );
    }
    // Defense in depth: even if the bounce gate at finalise-time missed a CEO
    // approval (e.g. older data, race, manual SQL), refuse payment when the
    // required approvals aren't in place. Finance should never be the layer
    // that lets an unapproved indent leak through.
    if (indent.techApprovalStatus !== 'APPROVED') {
      throw new BadRequestException(
        `Cannot pay ${indent.serialNo} — Tech approval is ${indent.techApprovalStatus}. Ask an admin to approve first.`,
      );
    }
    const needsCeoForPayment = ceoApprovalRequiredFor(Number(indent.grandTotal), indent.currency);
    if (needsCeoForPayment && indent.ceoApprovalStatus !== 'APPROVED') {
      throw new BadRequestException(
        `Cannot pay ${indent.serialNo} (₹${Number(indent.grandTotal).toLocaleString()}) — CEO approval is ${indent.ceoApprovalStatus}. Required for amounts ≥ ₹${CEO_APPROVAL_THRESHOLD().toLocaleString()}.`,
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Atomic claim — without it, two finance users racing the mark-paid
      // button could both pass the AWAITING_PAYMENT check above and both
      // overwrite payment metadata (txnId, paidById, paidAt). The earlier
      // request approve/reject fix used the same pattern.
      const claim = await tx.indent.updateMany({
        where: { id, status: 'AWAITING_PAYMENT' },
        data: {
          status: IndentStatus.PAYMENT_DONE,
          currentHolder: STATUS_HOLDERS.PAYMENT_DONE,
          holderSince: new Date(),
          paymentTransactionId: body.transactionId!.trim(),
          paymentReceiptPath: receiptPath || undefined,
          paidById: currentUser.id,
          paidAt: new Date(),
        },
      });
      if (claim.count === 0) {
        const fresh = await tx.indent.findUnique({ where: { id }, select: { status: true } });
        throw new ConflictException(
          `${indent.serialNo} was just acted on by someone else — it is now ${fresh?.status ?? 'UNKNOWN'}. Refresh and try again.`,
        );
      }
      // Each file gets its own row; `paymentReceiptPath` above keeps the first
      // one so the many places that read it as "is there proof?" still work.
      if (receipts?.length) {
        await tx.paymentReceipt.createMany({
          data: receipts.map((f) => ({
            indentId: id,
            vendorOrderId: null,
            filePath: f.path,
            fileName: f.originalname,
            fileSize: f.size ?? 0,
            mimeType: f.mimetype || 'application/octet-stream',
            uploadedById: currentUser.id,
          })),
        });
      }
      const updated = await tx.indent.findUnique({ where: { id } });

      await tx.indentStatusLog.create({
        data: {
          indentId: id,
          fromStatus: 'AWAITING_PAYMENT',
          toStatus: 'PAYMENT_DONE',
          changedById: currentUser.id,
          notes: body.notes
            ? `Paid by ${currentUser.name} — txn ${body.transactionId}. ${body.notes}`
            : `Paid by ${currentUser.name} — txn ${body.transactionId}`,
        },
      });

      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'PAYMENT_DONE', currentUser.id,
        `Paid via ${body.transactionId}${receiptPath ? ' (receipt attached)' : ''}`,
      );

      // Notify procurement + responsible persons + creator.
      const procurement = await tx.user.findMany({ where: { role: 'PROCUREMENT', isActive: true, deletedAt: null } });
      const recipients = new Set<string>([
        indent.createdById,
        ...indent.responsiblePersons.map(rp => rp.userId),
        ...procurement.map(p => p.id),
      ]);
      recipients.delete(currentUser.id);
      await this.notificationsService.createManyNotifications(
        [...recipients].map((uid) => ({
          userId: uid,
          type: 'INFO' as const,
          title: `Payment done — ${indent.serialNo}`,
          // Was "Finance has paid IND-046 (₹1,500). Purchasing can go ahead..." — the
          // first half repeats the title, and the clip then dropped the half that
          // tells anyone what to do next.
          message: `${fmtMoney(indent.grandTotal, indent.currency)} paid — purchasing can place the order.`,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );

      return updated;
    });

    // Report back to Finance if an Associate Finance user made this payment.
    // Outside the transaction on purpose: the payment is committed, and a
    // notification must not hold a write lock or be able to roll it back.
    await this.notifyFinanceOfAssociatePayment(
      currentUser,
      { id, serialNo: indent.serialNo, paymentAssignedById: indent.paymentAssignedById },
      {
        kind: 'Payment',
        amount: fmtMoney(indent.grandTotal, indent.currency),
        transactionId: body.transactionId,
      },
    );

    return result;
  }

  /**
   * Roles that may pay without an assignment. Associate Finance is
   * deliberately absent: it pays only what Finance has handed to it.
   */
  private static readonly UNRESTRICTED_PAYERS: UserRole[] = [
    UserRole.FINANCE,
    UserRole.SUPER_ADMIN,
  ];

  /**
   * Gate every payment action on delegation.
   *
   * Associate Finance can now pay, which it previously could not at all — but
   * only for indents Finance has explicitly handed to it. That's the whole
   * point of the assignment: "AF can pay" must not become "AF can pay
   * anything". Finance and Super Admin are unrestricted, as before.
   *
   * Called from every payment entry point rather than relying on `@Roles`,
   * because the role check alone can't express "…but only these rows".
   */
  private assertMayPay(
    currentUser: AuthenticatedUser,
    indent: { serialNo: string; paymentAssigneeId?: string | null },
  ) {
    if (IndentsService.UNRESTRICTED_PAYERS.includes(currentUser.role)) return;
    if (currentUser.role !== UserRole.ASSOCIATE_FINANCE) {
      throw new ForbiddenException('Your role cannot record payments.');
    }
    if (!indent.paymentAssigneeId) {
      throw new ForbiddenException(
        `${indent.serialNo} has not been assigned to you. Finance assigns payments before they can be made.`,
      );
    }
    if (indent.paymentAssigneeId !== currentUser.id) {
      throw new ForbiddenException(
        `${indent.serialNo} is assigned to someone else. Ask Finance to reassign it if it should be yours.`,
      );
    }
  }

  /**
   * Tell Finance that an Associate Finance user has paid something.
   *
   * The whole point of delegating payments is that Finance keeps the master
   * control, and control you don't get told about isn't control — Finance
   * would have to go looking at the queue to discover money had moved. So
   * every payment an AF makes reports back.
   *
   * Recipients: the Finance user who assigned it (they were expecting it),
   * plus every other active FINANCE user so it isn't missed while that person
   * is away. Never the payer, and only for AF payments — notifying Finance
   * about Finance's own payment is self-noise.
   *
   * Best-effort by design: the payment has already committed, and a
   * notification failure must not roll it back or surface as an error.
   */
  private async notifyFinanceOfAssociatePayment(
    currentUser: AuthenticatedUser,
    indent: { id: string; serialNo: string; paymentAssignedById?: string | null },
    detail: { amount?: string; transactionId?: string; kind: string },
  ) {
    if (currentUser.role !== UserRole.ASSOCIATE_FINANCE) return;
    try {
      const financeUsers = await this.prisma.user.findMany({
        where: {
          role: UserRole.FINANCE,
          deletedAt: null,
          isActive: true,
          id: { not: currentUser.id },
        },
        select: { id: true },
      });
      const recipientIds = new Set(financeUsers.map((u) => u.id));
      // The assigner first — they delegated it and are waiting on it. They may
      // be a SUPER_ADMIN rather than FINANCE, which the query above wouldn't
      // have caught.
      if (indent.paymentAssignedById && indent.paymentAssignedById !== currentUser.id) {
        recipientIds.add(indent.paymentAssignedById);
      }
      if (recipientIds.size === 0) return;

      await this.notificationsService.createManyNotifications(
        [...recipientIds].map((userId) => ({
          userId,
          type: 'INFO' as const,
          title: `${detail.kind} paid by ${currentUser.name} — ${indent.serialNo}`,
          message:
            `${currentUser.name} (Associate Finance) recorded ${detail.kind.toLowerCase()} for ` +
            `${indent.serialNo}` +
            (detail.amount ? ` of ${detail.amount}` : '') +
            (detail.transactionId ? `, txn ${detail.transactionId}` : '') +
            // Only the person who assigned it did assign it — every other
            // Finance user is told as a colleague, not "you assigned this".
            (userId === indent.paymentAssignedById ? '. You assigned this payment; it has now been made.' : '.'),
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        })),
      );
    } catch (e: any) {
      console.error('[Indents.notifyFinanceOfAssociatePayment] failed:', e?.message || e);
    }
  }

  /**
   * Hand a batch of indents to an Associate Finance user for payment — or take
   * them back by passing `assigneeId: null`.
   *
   * Bulk by design: Finance triages the AWAITING_PAYMENT queue in one pass, so
   * assigning one at a time would be the wrong shape of work. Partial success
   * is reported per indent rather than failing the whole batch, matching the
   * `runPerId` pattern the bulk actions elsewhere use — one indent that has
   * moved on shouldn't block the other nineteen.
   */
  async assignPayments(
    currentUser: AuthenticatedUser,
    indentIds: string[],
    assigneeId: string | null,
  ) {
    if (!Array.isArray(indentIds) || indentIds.length === 0) {
      throw new BadRequestException('Select at least one indent to assign.');
    }
    if (indentIds.length > 200) {
      throw new BadRequestException('Assign at most 200 indents at a time.');
    }

    let assignee: { id: string; name: string; role: UserRole } | null = null;
    if (assigneeId) {
      assignee = await this.prisma.user.findFirst({
        where: { id: assigneeId, deletedAt: null, isActive: true },
        select: { id: true, name: true, role: true },
      });
      if (!assignee) {
        throw new BadRequestException('That user does not exist or is deactivated.');
      }
      if (assignee.role !== UserRole.ASSOCIATE_FINANCE) {
        throw new BadRequestException(
          'Payments can only be assigned to an Associate Finance user. ' +
            'Finance and Super Admin can already pay anything without an assignment.',
        );
      }
    }

    const indents = await this.prisma.indent.findMany({
      where: { id: { in: indentIds } },
      select: { id: true, serialNo: true, status: true, grandTotal: true, currency: true, paymentAssigneeId: true },
    });
    const found = new Set(indents.map((i) => i.id));
    const assigned: string[] = [];
    const skipped: Array<{ id: string; serialNo?: string; reason: string }> = [];

    for (const id of indentIds) {
      if (!found.has(id)) {
        skipped.push({ id, reason: 'Not found (or withdrawn).' });
      }
    }

    for (const indent of indents) {
      // Only worth assigning while there is something to pay. PER_VENDOR
      // payable statuses are reused so a partially-received multi-vendor
      // indent — which still has vendors to pay — can be delegated too.
      if (!PER_VENDOR_PAYABLE_INDENT_STATUSES.includes(indent.status)) {
        skipped.push({
          id: indent.id,
          serialNo: indent.serialNo,
          reason: `Is ${indent.status}, so there is nothing awaiting payment.`,
        });
        continue;
      }
      assigned.push(indent.id);
    }

    if (assigned.length > 0) {
      await this.prisma.indent.updateMany({
        where: { id: { in: assigned } },
        data: {
          paymentAssigneeId: assignee?.id ?? null,
          paymentAssignedById: assignee ? currentUser.id : null,
          paymentAssignedAt: assignee ? new Date() : null,
        },
      });
    }

    // Tell the assignee what landed on their desk. One notification for the
    // batch, not one per indent — twenty separate bells for a single triage
    // pass is how people learn to ignore notifications.
    if (assignee && assigned.length > 0) {
      const serials = indents
        .filter((i) => assigned.includes(i.id))
        .map((i) => i.serialNo);
      try {
        await this.notificationsService.createNotification({
          userId: assignee.id,
          type: 'INFO',
          title: `${assigned.length} payment${assigned.length === 1 ? '' : 's'} assigned to you`,
          message:
            `${currentUser.name} assigned ${assigned.length} indent${assigned.length === 1 ? '' : 's'} ` +
            `for you to pay: ${serials.slice(0, 8).join(', ')}` +
            (serials.length > 8 ? ` and ${serials.length - 8} more.` : '.'),
          relatedEntityId: assigned[0],
          relatedEntityType: 'INDENT',
        });
      } catch (e: any) {
        // Matches this service's logging style (no Nest Logger here).
        console.error('[Indents.assignPayments] notify assignee failed:', e?.message || e);
      }
    }

    // Whoever had these before and has just lost them — moved to someone else
    // or taken back. They used to find out when the rows left their queue.
    const lostBy = new Map<string, string[]>();
    for (const i of indents as any[]) {
      if (!assigned.includes(i.id)) continue;
      const prev = i.paymentAssigneeId as string | null | undefined;
      if (!prev || prev === assignee?.id || prev === currentUser.id) continue;
      lostBy.set(prev, [...(lostBy.get(prev) ?? []), i.serialNo]);
    }
    if (lostBy.size > 0) {
      try {
        await this.notificationsService.createManyNotifications(
          [...lostBy].map(([userId, serials]) => ({
            userId,
            type: 'INFO' as const,
            title: `${serials.length} payment${serials.length === 1 ? '' : 's'} taken off your list`,
            message: `${currentUser.name} ${assignee ? `reassigned to ${assignee.name}` : 'took back'}: ${serials.slice(0, 8).join(', ')}${serials.length > 8 ? ` and ${serials.length - 8} more` : ''}. Nothing more needed from you on ${serials.length === 1 ? 'it' : 'them'}.`,
            relatedEntityId: (indents as any[]).find((i) => i.serialNo === serials[0])?.id,
            relatedEntityType: 'INDENT',
          })),
        );
      } catch (e: any) {
        console.error('[Indents.assignPayments] notify previous assignee failed:', e?.message || e);
      }
    }

    console.log(
      '[Indents.assignPayments]',
      assignee
        ? `${currentUser.email ?? currentUser.id} assigned ${assigned.length} payment(s) to ${assignee.name}`
        : `${currentUser.email ?? currentUser.id} unassigned ${assigned.length} payment(s)`,
    );

    return {
      assigneeId: assignee?.id ?? null,
      assigneeName: assignee?.name ?? null,
      assignedCount: assigned.length,
      skipped,
    };
  }

  /**
   * Who Finance can hand payments to — active Associate Finance users.
   *
   * Its own endpoint rather than a filter on `/users` so Finance doesn't need
   * the user-management surface just to pick a colleague from a dropdown.
   */
  async listPaymentAssignees() {
    return this.prisma.user.findMany({
      where: { role: UserRole.ASSOCIATE_FINANCE, deletedAt: null, isActive: true },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });
  }

  /**
   * Finance marks ONE vendor order as paid. Each vendor order is its own website
   * checkout, so it carries its OWN transaction id + receipt — one wire/cheque/
   * card payment can't cover 200 vendors. The indent only rolls up to
   * PAYMENT_DONE once the LAST outstanding vendor order clears; until then it
   * stays in AWAITING_PAYMENT with a mix of paid + unpaid vendor orders.
   */
  async markVendorOrderPaid(
    currentUser: AuthenticatedUser,
    indentId: string,
    orderId: string,
    body: { transactionId?: string; notes?: string; allocationIds?: string[] },
    receiptPath?: string,
  ) {
    if (!body.transactionId || !body.transactionId.trim()) {
      throw new BadRequestException('A transaction ID is required.');
    }
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { createdBy: { select: SAFE_USER_SELECT }, responsiblePersons: true, vendorOrders: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    // Associate Finance may pay only what Finance assigned to it.
    this.assertMayPay(currentUser, indent);
    // The gate that matters for a PER-VENDOR payment is the ORDER's status
    // (checked below), not the parent indent's.
    //
    // This used to require `indent.status === 'AWAITING_PAYMENT'`, which
    // deadlocked any multi-vendor indent with staggered vendors. The rollup
    // advances an indent to PARTIALLY_RECEIVED as soon as ONE vendor order is
    // RECEIVED, and nothing on that path requires the others to be paid — so
    // vendor A could be paid, ordered and delivered while vendor B's order was
    // still AWAITING_PAYMENT, at which point the indent sat at
    // PARTIALLY_RECEIVED and B could never be paid: retry-payment needs
    // PAYMENT_DONE, reopenQuotation needs READY_FOR_PAYMENT/AWAITING_PAYMENT,
    // and the generic PATCH has no route back either.
    //
    // See PER_VENDOR_PAYABLE_INDENT_STATUSES at module scope.
    if (!PER_VENDOR_PAYABLE_INDENT_STATUSES.includes(indent.status)) {
      throw new BadRequestException(
        `Cannot mark paid — indent is currently ${indent.status}. A vendor order can only be paid once the indent has reached Finance and before it is closed.`,
      );
    }
    // Same approval gates as the indent-level markPaid — finance must never be
    // the layer that lets an unapproved indent leak through, even per-vendor.
    if (indent.techApprovalStatus !== 'APPROVED') {
      throw new BadRequestException(
        `Cannot pay ${indent.serialNo} — Tech approval is ${indent.techApprovalStatus}. Ask an admin to approve first.`,
      );
    }
    const needsCeoForPayment = ceoApprovalRequiredFor(Number(indent.grandTotal), indent.currency);
    if (needsCeoForPayment && indent.ceoApprovalStatus !== 'APPROVED') {
      throw new BadRequestException(
        `Cannot pay ${indent.serialNo} (₹${Number(indent.grandTotal).toLocaleString()}) — CEO approval is ${indent.ceoApprovalStatus}. Required for amounts ≥ ₹${CEO_APPROVAL_THRESHOLD().toLocaleString()}.`,
      );
    }
    const order = indent.vendorOrders.find((o) => o.id === orderId);
    if (!order) throw new NotFoundException('Vendor order not found on this indent.');
    if (order.status !== 'AWAITING_PAYMENT') {
      throw new BadRequestException(
        `Cannot pay ${order.vendorName} — its order is ${order.status}, expected AWAITING_PAYMENT.`,
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Resolve which order finance actually pays. Ticking a STRICT subset of
      // this vendor's lines peels them into a sibling order and pays THAT — the
      // unselected lines stay AWAITING_PAYMENT on the parent, so one vendor's
      // items can settle on different clocks. No selection (or every line) pays
      // the whole order, byte-for-byte today's behavior.
      const targetId = await this.resolveSubsetTargetTx(tx, orderId, body.allocationIds);

      // Atomic claim on the TARGET vendor order — two finance users racing the
      // same vendor's button can't both stamp txn metadata. Mirrors markPaid.
      const claim = await tx.vendorOrder.updateMany({
        where: { id: targetId, status: 'AWAITING_PAYMENT' },
        data: {
          status: VendorOrderStatus.PAID,
          paymentTransactionId: body.transactionId!.trim(),
          paymentReceiptPath: receiptPath || undefined,
          paidById: currentUser.id,
          paidAt: new Date(),
        },
      });
      if (claim.count === 0) {
        const fresh = await tx.vendorOrder.findUnique({ where: { id: targetId }, select: { status: true } });
        throw new ConflictException(
          `${order.vendorName}'s order was just acted on by someone else — it is now ${fresh?.status ?? 'UNKNOWN'}. Refresh and try again.`,
        );
      }

      // Re-read the paid order for its OWN amount — after a split the child
      // carries only the selected lines' total, so the audit line foots.
      const paid = await tx.vendorOrder.findUnique({
        where: { id: targetId },
        select: { vendorName: true, currency: true, amount: true },
      });
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId, 'VENDOR_ORDER_PAID', currentUser.id,
        `${paid?.vendorName ?? order.vendorName} (${paid?.currency ?? order.currency} ${Number(paid?.amount ?? order.amount).toLocaleString()}) paid — txn ${body.transactionId!.trim()}${receiptPath ? ' (receipt attached)' : ''}${body.notes?.trim() ? `. ${body.notes.trim()}` : ''}`,
      );

      // Roll the indent up to PAYMENT_DONE once every non-cancelled vendor order
      // is paid (or beyond). Sequential finance clicks are the norm; the
      // AWAITING_PAYMENT-guarded updateMany makes the "last one out" write
      // idempotent so only one request fires the status log + notifications.
      const orders = await tx.vendorOrder.findMany({
        where: { indentId },
        select: { status: true, paymentTransactionId: true },
      });
      const active = orders.filter((o) => o.status !== 'CANCELLED');
      const PAID_OR_BEYOND: VendorOrderStatus[] = [
        VendorOrderStatus.PAID, VendorOrderStatus.ORDERED, VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED,
      ];
      const allPaid = active.length > 0 && active.every((o) => PAID_OR_BEYOND.includes(o.status));
      // Hold at AWAITING_PAYMENT while any firm-quote line is still un-sent
      // (subset send-to-finance). No-op for fully-sent indents.
      const unsent = allPaid ? await this.hasUnsentLinesTx(tx, indentId) : false;

      if (allPaid && !unsent) {
        const txnSummary = active.length === 1
          ? (active[0].paymentTransactionId ?? body.transactionId!.trim())
          : 'MULTIPLE (per-vendor — see vendor orders)';
        const advanced = await tx.indent.updateMany({
          where: { id: indentId, status: 'AWAITING_PAYMENT' },
          data: {
            status: IndentStatus.PAYMENT_DONE,
            currentHolder: STATUS_HOLDERS.PAYMENT_DONE,
            holderSince: new Date(),
            paymentTransactionId: txnSummary,
            paidById: currentUser.id,
            paidAt: new Date(),
          },
        });
        if (advanced.count === 1) {
          await tx.indentStatusLog.create({
            data: {
              indentId,
              fromStatus: 'AWAITING_PAYMENT',
              toStatus: 'PAYMENT_DONE',
              changedById: currentUser.id,
              notes: `All ${active.length} vendor order(s) paid — ${currentUser.name}`,
            },
          });
          await this.approvalHistory.logAction(
            tx, 'INDENT', indentId, 'PAYMENT_DONE', currentUser.id,
            `All ${active.length} vendor order(s) paid`,
          );
          const procurement = await tx.user.findMany({ where: { role: 'PROCUREMENT', isActive: true, deletedAt: null } });
          const recipients = new Set<string>([
            indent.createdById,
            ...indent.responsiblePersons.map((rp) => rp.userId),
            ...procurement.map((p) => p.id),
          ]);
          recipients.delete(currentUser.id);
          await this.notificationsService.createManyNotifications(
            [...recipients].map((uid) => ({
              userId: uid,
              type: 'INFO' as const,
              title: `Payment done — ${indent.serialNo}`,
              message: `Finance paid ${active.length} vendor order${active.length === 1 ? '' : 's'}. Go ahead and place ${active.length === 1 ? 'it' : 'them'}.`,
              relatedEntityId: indentId,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        }
      }

      return tx.indent.findUnique({ where: { id: indentId } });
    });

    // Report back to Finance if an Associate Finance user made this payment.
    // Outside the transaction: the payment is committed, and a notification
    // must not hold a write lock or be able to roll it back.
    await this.notifyFinanceOfAssociatePayment(
      currentUser,
      { id: indentId, serialNo: indent.serialNo, paymentAssignedById: indent.paymentAssignedById },
      { kind: 'Vendor payment', transactionId: body.transactionId },
    );

    return result;
  }

  /**
   * Update the refund of ONE vendor order. Each vendor order was its own
   * website checkout in its own currency, so its refund is chased + recorded
   * in that SAME native currency — no INR collapse, no FX-drift mismatch
   * (the bug that made a stored "expected back" disagree with a re-converted
   * indent total). Both Procurement (chasing) and Finance (verifying) call
   * this. Race-safe via updateMany with a refundStatus guard.
   *
   * After each per-vendor change the indent-level refundStatus is rolled up
   * (PENDING > DISPUTED > RECEIVED > WRITE_OFF) so the Refunds queue / sidebar
   * keep working off the single indent flag, while the money math lives on the
   * vendor orders in their own currencies.
   */
  async updateVendorOrderRefund(
    currentUser: AuthenticatedUser,
    indentId: string,
    orderId: string,
    body: { status?: any; receivedDate?: string; receivedAmount?: number | string; transactionId?: string; notes?: string },
    receiptPath?: string,
  ) {
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { createdBy: { select: SAFE_USER_SELECT }, responsiblePersons: true, vendorOrders: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    const order = indent.vendorOrders.find((o) => o.id === orderId);
    if (!order) throw new NotFoundException('Vendor order not found on this indent.');
    if (order.refundStatus === 'NONE') {
      throw new BadRequestException(
        `${order.vendorName} has no refund tracked — nothing to update.`,
      );
    }

    const ALLOWED_REFUND: Record<string, string[]> = {
      PENDING:   ['RECEIVED', 'WRITE_OFF', 'DISPUTED'],
      DISPUTED:  ['RECEIVED', 'WRITE_OFF', 'PENDING'],
      WRITE_OFF: ['RECEIVED'],
      RECEIVED:  [],
      NONE:      [],
    };
    const fromRefund = order.refundStatus as string;
    const toRefund = String(body.status || '').trim().toUpperCase();
    if (!ALLOWED_REFUND[fromRefund]?.includes(toRefund)) {
      throw new BadRequestException(
        `Cannot move ${order.vendorName}'s refund from ${fromRefund} to ${toRefund || '(none)'}.`,
      );
    }

    const cur = (order.currency || 'INR').toUpperCase();
    const orderAmount = Number(order.amount);
    const recv = body.receivedAmount != null && body.receivedAmount !== ''
      ? Number(body.receivedAmount)
      : undefined;

    if (toRefund === 'RECEIVED') {
      if (recv == null || isNaN(recv) || recv <= 0) {
        throw new BadRequestException('A positive received amount is required to mark RECEIVED.');
      }
      // Ceiling in the vendor order's OWN currency — a refund can't return more
      // than that vendor was paid. No conversion, so this can never disagree
      // with a re-converted indent total.
      if (orderAmount > 0 && recv > orderAmount) {
        throw new BadRequestException(
          `Received refund (${cur} ${recv.toLocaleString()}) cannot exceed ${order.vendorName}'s order total (${cur} ${orderAmount.toLocaleString()}).`,
        );
      }
    }
    if ((toRefund === 'WRITE_OFF' || toRefund === 'DISPUTED') && !body.notes?.trim()) {
      throw new BadRequestException(
        'Notes are required to ' + (toRefund === 'WRITE_OFF' ? 'write off' : 'dispute') + ' a refund.',
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const updateData: any = {
        refundStatus: toRefund,
        refundUpdatedById: currentUser.id,
        refundUpdatedAt: new Date(),
      };
      if (toRefund === 'RECEIVED') {
        updateData.refundReceivedDate = body.receivedDate ? new Date(body.receivedDate) : new Date();
        updateData.refundReceivedAmount = recv;
        if (body.transactionId?.trim()) updateData.refundTransactionId = body.transactionId.trim();
      }
      if (body.notes?.trim()) updateData.refundNotes = body.notes.trim();
      if (receiptPath) updateData.refundReceiptPath = receiptPath;

      // Race-safe claim — refuse if this vendor's refund drifted under us.
      const claim = await tx.vendorOrder.updateMany({
        where: { id: orderId, refundStatus: fromRefund as any },
        data: updateData,
      });
      if (claim.count === 0) {
        const fresh = await tx.vendorOrder.findUnique({ where: { id: orderId }, select: { refundStatus: true } });
        throw new ConflictException(
          `${order.vendorName}'s refund is no longer ${fromRefund} (now ${fresh?.refundStatus ?? 'UNKNOWN'}) — refresh and try again.`,
        );
      }

      const actionMap: Record<string, string> = {
        RECEIVED:  'VENDOR_REFUND_RECEIVED',
        DISPUTED:  'VENDOR_REFUND_DISPUTED',
        WRITE_OFF: 'VENDOR_REFUND_WRITE_OFF',
        PENDING:   'VENDOR_REFUND_REOPENED',
      };
      const noteBits: string[] = [`${order.vendorName}`];
      if (toRefund === 'RECEIVED') noteBits.push(`${cur} ${Number(recv).toLocaleString()} received`);
      else noteBits.push(toRefund.toLowerCase());
      if (body.transactionId?.trim()) noteBits.push(`txn ${body.transactionId.trim()}`);
      if (receiptPath) noteBits.push('receipt attached');
      if (body.notes?.trim()) noteBits.push(body.notes.trim());
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId, actionMap[toRefund] || 'VENDOR_REFUND_UPDATED', currentUser.id,
        noteBits.join(' · '),
      );

      // Roll the indent-level refundStatus up from every vendor that carries a
      // tracked refund. Priority keeps the Refunds queue lit while anything is
      // still open (PENDING/DISPUTED) and closes it only once all are settled.
      // refundReceivedAmount is summed back to INR purely for the queue's
      // headline number — validation never reads it (that's per-vendor above).
      const all = await tx.vendorOrder.findMany({
        where: { indentId },
        select: { refundStatus: true, refundReceivedAmount: true, currency: true },
      });
      const tracked = all.filter((o) => o.refundStatus !== 'NONE');
      let rolled: string = 'NONE';
      if (tracked.length > 0) {
        if (tracked.some((o) => o.refundStatus === 'PENDING')) rolled = 'PENDING';
        else if (tracked.some((o) => o.refundStatus === 'DISPUTED')) rolled = 'DISPUTED';
        else if (tracked.some((o) => o.refundStatus === 'RECEIVED')) rolled = 'RECEIVED';
        else rolled = 'WRITE_OFF';
      }
      // Roll the received amounts up in the INDENT's own currency — NOT a blind
      // INR collapse. Storing INR here contradicted this method's own contract
      // (refunds are kept native, see the doc above) AND double-converted
      // downstream: updateRefund and the cancel-seeding path both write this
      // column in native currency, and both consumers re-apply the rate —
      // RefundsPage's "Recovered" tile does toInr(refundReceivedAmount, currency)
      // and SuperAdminFinances labels it "{indent.currency} {amount}". A single
      // foreign-currency indent settled through THIS per-vendor path therefore
      // showed its refund multiplied by the rate (e.g. a USD refund ×83).
      // For a single-currency indent every vendor order shares indent.currency,
      // so this is a plain native sum; for a multi-currency indent the indent
      // currency is already INR (rollupTotals normalises), and toInr converts
      // each vendor's native refund into that same INR — the two branches
      // converge, and the stored figure always matches indent.currency.
      const indentCurrency = (indent.currency || 'INR').toUpperCase().trim();
      const receivedNative = tracked
        .filter((o) => o.refundStatus === 'RECEIVED' && o.refundReceivedAmount != null)
        .reduce((s, o) => {
          const oc = (o.currency || 'INR').toUpperCase().trim();
          return s + (oc === indentCurrency
            ? Number(o.refundReceivedAmount)                       // native — no conversion
            : toInr(Number(o.refundReceivedAmount), o.currency));  // mixed indent → normalise to INR (= indent.currency)
        }, 0);
      await tx.indent.update({
        where: { id: indentId },
        data: {
          refundStatus: rolled as any,
          refundReceivedAmount: receivedNative > 0 ? Math.round(receivedNative * 100) / 100 : undefined,
          refundUpdatedById: currentUser.id,
          refundUpdatedAt: new Date(),
        },
      });

      // Cross-notify — procurement updates → finance hears; finance updates →
      // procurement + creator hear. Names the vendor so multi-vendor refunds
      // read cleanly ("Robu.in refund received — IND-007").
      const isProcurement = currentUser.role === UserRole.PROCUREMENT;
      const recipientRoles = isProcurement
        ? [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE]
        : [UserRole.PROCUREMENT];
      const recipients = await tx.user.findMany({
        where: { role: { in: recipientRoles }, deletedAt: null },
        select: { id: true },
      });
      const friendly: Record<string, string> = {
        RECEIVED:  'Refund received',
        DISPUTED:  'Refund disputed',
        WRITE_OFF: 'Refund written off',
        PENDING:   'Refund re-opened',
      };
      // Plain phrasing for the message body — the title already carries the
      // friendly label. Avoids "refund refund received" and stops the raw enum
      // ("moved to write_off") from leaking into user-facing text.
      const refundState: Record<string, string> = {
        RECEIVED:  'has come through',
        DISPUTED:  'is being disputed by the vendor',
        WRITE_OFF: "has been written off — we won't be getting it back",
        PENDING:   'has been re-opened',
      };
      const refundPhrase = refundState[toRefund] || `is now ${String(toRefund).toLowerCase()}`;
      const title = `${friendly[toRefund] || 'Refund updated'} — ${indent.serialNo}`;
      await this.notificationsService.createManyNotifications(
        recipients.map((r: { id: string }) => ({
          userId: r.id,
          type: toRefund === 'WRITE_OFF' || toRefund === 'DISPUTED' ? ('WARNING' as const) : ('INFO' as const),
          title,
          message: `${order.vendorName}'s refund on ${indent.serialNo} ${refundPhrase} (updated by ${currentUser.name}).`,
          relatedEntityId: indentId,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
      if (indent.createdById !== currentUser.id) {
        await this.notificationsService.createNotification({
          userId: indent.createdById,
          type: 'INFO',
          title,
          message: `${order.vendorName}'s refund on ${indent.serialNo} ${refundPhrase}.`,
          relatedEntityId: indentId,
          relatedEntityType: 'INDENT',
        }, tx);
      }

      return tx.indent.findUnique({ where: { id: indentId } });
    });
  }

  /**
   * Per-vendor "mark ordered" + ETA revision. Each vendor order is a separate
   * website checkout placed on its own clock — so ordering is per-vendor, with
   * its own expected delivery date + carrier/tracking notes (mirrors the
   * per-vendor payment + refund flows).
   *
   *   - From PAID → transition this vendor order to ORDERED, stamp orderedAt/By,
   *     and record the ETA + tracking notes.
   *   - From ORDERED / IN_TRANSIT → pure ETA revision (the vendor moved their
   *     date); the status is left untouched.
   *
   * Indent rollup: the indent flips to ORDERED only once EVERY non-cancelled
   * vendor order is ORDERED or beyond. The indent-level expectedDeliveryDate is
   * the MAX across vendor ETAs — the requester's order is complete only when
   * the slowest vendor delivers, so that's the date they plan around.
   */
  async updateVendorOrderOrdering(
    currentUser: AuthenticatedUser,
    indentId: string,
    orderId: string,
    body: { expectedDeliveryDate?: string; expectedDeliveryHasTime?: boolean; trackingNotes?: string; allocationIds?: string[] },
  ) {
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      include: { createdBy: { select: SAFE_USER_SELECT }, responsiblePersons: true, vendorOrders: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    const order = indent.vendorOrders.find((o) => o.id === orderId);
    if (!order) throw new NotFoundException('Vendor order not found on this indent.');

    const from = order.status as VendorOrderStatus;
    const isMarkOrdered = from === VendorOrderStatus.PAID;
    const isEtaRevision = from === VendorOrderStatus.ORDERED || from === VendorOrderStatus.IN_TRANSIT;
    if (!isMarkOrdered && !isEtaRevision) {
      throw new BadRequestException(
        `${order.vendorName} is ${from} — an order can only be placed once it's PAID, and its ETA can only be revised while ORDERED or IN_TRANSIT.`,
      );
    }

    // ETA is required both to place an order and to revise it (a revision's
    // whole purpose is to move the date).
    if (!body.expectedDeliveryDate) {
      throw new BadRequestException('expectedDeliveryDate is required.');
    }
    const eta = new Date(body.expectedDeliveryDate);
    if (!Number.isFinite(eta.getTime())) {
      throw new BadRequestException('expectedDeliveryDate is not a valid date.');
    }
    // Today is allowed; only an earlier IST day is "the past".
    if (isBeforeTodayIST(eta)) {
      throw new BadRequestException('expectedDeliveryDate cannot be in the past.');
    }
    const hasTime = body.expectedDeliveryHasTime === true;
    const trackingNotes = body.trackingNotes?.trim() || undefined;

    return this.prisma.$transaction(async (tx) => {
      // Placing an order can target a STRICT subset of this vendor's PAID lines:
      // peel them into a sibling order and place THAT, leaving the rest PAID for
      // a later run. ETA revisions always act on the whole order — once an order
      // is placed, the per-LINE shipment tracker is the granular tool, so a
      // subset there would just fragment orders for no gain.
      const targetId = isMarkOrdered
        ? await this.resolveSubsetTargetTx(tx, orderId, body.allocationIds)
        : orderId;

      const updateData: any = {
        expectedDeliveryDate: eta,
        expectedDeliveryHasTime: hasTime,
      };
      if (trackingNotes !== undefined) updateData.trackingNotes = trackingNotes;
      if (isMarkOrdered) {
        updateData.status = VendorOrderStatus.ORDERED;
        updateData.orderedAt = new Date();
        updateData.orderedById = currentUser.id;
      }

      // Race-safe claim — refuse if this vendor's status drifted under us.
      const claim = await tx.vendorOrder.updateMany({
        where: { id: targetId, status: from },
        data: updateData,
      });
      if (claim.count === 0) {
        const fresh = await tx.vendorOrder.findUnique({ where: { id: targetId }, select: { status: true } });
        throw new ConflictException(
          `${order.vendorName} is no longer ${from} (now ${fresh?.status ?? 'UNKNOWN'}) — refresh and try again.`,
        );
      }

      const fmt = (d: Date) => fmtDateIST(d);
      const noteBits: string[] = [order.vendorName];
      noteBits.push(isMarkOrdered ? `ordered · ETA ${fmt(eta)}` : `ETA → ${fmt(eta)}`);
      if (trackingNotes) noteBits.push(trackingNotes);
      await this.approvalHistory.logAction(
        tx, 'INDENT', indentId,
        isMarkOrdered ? 'VENDOR_ORDER_ORDERED' : 'VENDOR_ORDER_ETA_UPDATED',
        currentUser.id, noteBits.join(' · '),
      );

      // Roll the indent up. It's ORDERED once every non-cancelled vendor order
      // is ORDERED-or-beyond; its expectedDeliveryDate is the MAX vendor ETA
      // (the slowest vendor governs "everything's here").
      const all = await tx.vendorOrder.findMany({
        where: { indentId },
        select: { status: true, expectedDeliveryDate: true, expectedDeliveryHasTime: true },
      });
      const live = all.filter((o) => o.status !== 'CANCELLED');
      const ORDERED_PLUS = ['ORDERED', 'IN_TRANSIT', 'RECEIVED'];
      const allOrdered = live.length > 0 && live.every((o) => ORDERED_PLUS.includes(o.status));
      let maxEta: Date | null = null;
      let maxHasTime = false;
      for (const o of live) {
        if (o.expectedDeliveryDate == null) continue;
        const d = o.expectedDeliveryDate as Date;
        if (!maxEta || d.getTime() > maxEta.getTime()) { maxEta = d; maxHasTime = !!o.expectedDeliveryHasTime; }
      }

      const indentUpdate: any = {};
      if (maxEta) {
        indentUpdate.expectedDeliveryDate = maxEta;
        indentUpdate.expectedDeliveryHasTime = maxHasTime;
      }
      // Flip the indent to ORDERED only from a pre-ordered, orderable state —
      // never drag it backward from IN_TRANSIT/RECEIVED or sideways from a
      // terminal/earlier stage.
      const INDENT_ORDERABLE_FROM = ['PAYMENT_DONE', 'AWAITING_PAYMENT', 'READY_FOR_PAYMENT'];
      // Hold at the current stage while any firm-quote line is still un-sent
      // (subset send-to-finance). No-op for fully-sent indents.
      const unsent = allOrdered ? await this.hasUnsentLinesTx(tx, indentId) : false;
      const flipIndent = allOrdered && !unsent && INDENT_ORDERABLE_FROM.includes(indent.status);
      if (flipIndent) {
        indentUpdate.status = 'ORDERED';
        if (indent.vendorName) indentUpdate.currentHolder = `Vendor: ${indent.vendorName}`;
        indentUpdate.holderSince = new Date();
      }
      if (Object.keys(indentUpdate).length > 0) {
        // Conditional on the status read at the start: a cancel or a receive
        // landing meanwhile must not be overwritten back to ORDERED.
        const moved = await tx.indent.updateMany({ where: { id: indentId, status: indent.status }, data: indentUpdate });
        if (moved.count === 0) {
          throw new ConflictException(`${indent.serialNo} was just changed by someone else — refresh and try again.`);
        }
      }
      if (flipIndent) {
        await this.approvalHistory.logAction(
          tx, 'INDENT', indentId, 'STATUS_CHANGE', currentUser.id,
          'All vendor orders placed → ORDERED',
        );
        await tx.indentStatusLog.create({
          data: { indentId, fromStatus: indent.status as any, toStatus: 'ORDERED' as any, changedById: currentUser.id },
        });
      }

      // Notify requester + responsible persons — they watch the ETA on their
      // dashboard. Names the vendor so multi-vendor indents read cleanly.
      const recipients = new Set<string>([indent.createdById, ...indent.responsiblePersons.map((rp) => rp.userId)]);
      recipients.delete(currentUser.id);
      if (recipients.size > 0) {
        const title = isMarkOrdered
          ? `Order placed — ${indent.serialNo}`
          : `New delivery date — ${indent.serialNo}`;
        const message = isMarkOrdered
          ? `Your order with ${order.vendorName} has been placed — expected by ${fmt(eta)}${trackingNotes ? `. ${trackingNotes}` : ''}.`
          : `Delivery for your ${order.vendorName} order is now expected by ${fmt(eta)}${trackingNotes ? `. ${trackingNotes}` : ''}.`;
        await this.notificationsService.createManyNotifications(
          [...recipients].map((userId) => ({
            userId,
            type: 'INFO' as const,
            title,
            message,
            relatedEntityId: indentId,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }

      return tx.indent.findUnique({ where: { id: indentId } });
    });
  }

  /**
   * Deletes an indent (only if PENDING or APPROVED).
   * Wraps in a transaction so back-order linkage cleanup and the delete
   * either both succeed or both roll back.
   *
   * Auth: same rules as updateIndent — see assertCanModifyIndent.
   */
  async deleteIndent(currentUser: AuthenticatedUser, id: string) {
    const indent = await this.prisma.indent.findUnique({ where: { id } });
    if (!indent) throw new NotFoundException('Indent not found');
    if (indent.status !== 'PENDING' && indent.status !== 'APPROVED') {
      throw new BadRequestException('Can only delete indents in PENDING or APPROVED status');
    }

    this.assertCanModifyIndent(currentUser, indent);

    await this.prisma.$transaction(async (tx) => {
      // Any component request relying on this indent for back-order fulfilment
      // now has a dangling FK — clear the link before deleting the indent.
      // Capture them FIRST: once the link is cleared there's no way to find out
      // who was waiting, and they are exactly the people who need telling.
      const strandedRequests = await tx.componentRequest.findMany({
        where: { backorderIndentId: id, qtyShortfall: { gt: 0 } },
        include: { inventoryItem: true },
      });
      await tx.componentRequest.updateMany({
        where: { backorderIndentId: id },
        data: { qtyShortfall: 0, backorderIndentId: null },
      });

      // Whoever was holding the indent loses it from their queue, and anyone
      // waiting on it for a back-order will now never be fulfilled. Deleting it
      // used to say nothing to either group — the same silent-disappearance
      // problem as a revoked approval. (The approval-flow rejection path already
      // does this; the delete path was the one that didn't.)
      const rps = await tx.indentResponsiblePerson.findMany({
        where: { indentId: id },
        select: { userId: true },
      });
      const stakeholders = new Set<string>([indent.createdById, ...rps.map((rp: { userId: string }) => rp.userId)]);
      // null when the indent had no price set — "₹0" would read as "free".
      const withdrawnMoney = fmtMoneyOrTbd(indent.grandTotal, indent.currency);
      if (indent.status === 'APPROVED') {
        const procurement = await tx.user.findMany({
          where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null },
          select: { id: true },
        });
        for (const p of procurement) stakeholders.add(p.id);
      }
      // Still waiting on approval: it sat in the department admins' queue and
      // the requester's manager's — tell them it is gone rather than letting it
      // vanish from under them.
      if (indent.status === 'PENDING') {
        const admins = await tx.adminDepartment.findMany({
          where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId },
          select: { userId: true },
        });
        for (const a of admins) stakeholders.add(a.userId);
        for (const m of await managersCoveringUser(tx, indent.createdById)) stakeholders.add(m);
      }
      stakeholders.delete(currentUser.id);
      if (stakeholders.size > 0) {
        await this.notificationsService.createManyNotifications(
          [...stakeholders].map((userId) => ({
            userId,
            type: 'WARNING' as const,
            title: `Indent withdrawn — ${indent.serialNo}`,
            message: `${currentUser.name} withdrew it${withdrawnMoney ? ` · ${withdrawnMoney}` : ''}. No longer being purchased.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }
      await this.notificationsService.createManyNotifications(
        strandedRequests
          .filter((lr: any) => lr.createdById !== currentUser.id)
          .map((lr: any) => ({
            userId: lr.createdById,
            type: 'WARNING' as const,
            title: `Remaining items won't be reordered — ${lr.serialNo}`,
            message: `The reorder for ${lr.qtyShortfall} × ${lr.inventoryItem?.name || 'item'} was withdrawn. Raise a new request if still needed.`,
            relatedEntityId: lr.id,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
        tx,
      );

      await tx.indent.delete({ where: { id } });
    });
    return { message: 'Indent deleted successfully' };
  }

  /**
   * Shared refund-detail validation for both cancel-with-refund and
   * reorder-with-refund. Assumes refundStatus is already known to be one of
   * the four valid outcomes; checks the conditionally-required fields:
   *   RECEIVED            → positive amount ≤ indent total + proof (txn/notes)
   *   WRITE_OFF / DISPUTED → explanatory notes
   */
  private assertRefundDetailsValid(
    dto: {
      refundStatus?: any;
      refundReceivedAmount?: number;
      refundTransactionId?: string;
      refundNotes?: string;
    },
    grandTotal: number,
  ) {
    if (dto.refundStatus === 'RECEIVED') {
      if (dto.refundReceivedAmount == null || dto.refundReceivedAmount <= 0) {
        throw new BadRequestException('Received refund must include a positive received amount.');
      }
      // Ceiling: a refund can't return more money than the indent was worth.
      // Guard only when grandTotal is known (>0) so a price-TBD indent that
      // somehow reaches a paid state isn't falsely blocked.
      if (grandTotal > 0 && dto.refundReceivedAmount > grandTotal) {
        throw new BadRequestException(
          `Received refund (₹${Number(dto.refundReceivedAmount).toLocaleString('en-IN')}) cannot exceed the indent total (₹${Number(grandTotal).toLocaleString('en-IN')}).`,
        );
      }
      // Need at least ONE piece of proof — txn ref or notes. Without this,
      // finance has no audit trail explaining where the received amount came
      // from (vendor email? bank credit? cash?).
      if (!dto.refundTransactionId?.trim() && !dto.refundNotes?.trim()) {
        throw new BadRequestException(
          'Received refund needs proof — provide either a transaction reference or notes explaining the credit.',
        );
      }
    }
    // WRITE_OFF + DISPUTED both need an explanation in notes. WRITE_OFF is
    // "money lost, here's why"; DISPUTED is "vendor refuses, here's what they
    // said".
    if ((dto.refundStatus === 'WRITE_OFF' || dto.refundStatus === 'DISPUTED') && !dto.refundNotes?.trim()) {
      const verb = dto.refundStatus === 'WRITE_OFF' ? 'write off' : 'mark as disputed';
      throw new BadRequestException(`Notes are required to ${verb} a refund.`);
    }
  }

  /**
   * Updates an indent's status with state machine validation, timeline logging, and notifications.
   */
  async updateStatus(currentUser: AuthenticatedUser, id: string, dto: UpdateIndentStatusDto) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      include: {
        createdBy: { select: SAFE_USER_SELECT },
        responsiblePersons: { include: { user: { select: SAFE_USER_SELECT } } },
        // Items needed by the finalize coherence check below to compute
        // friendly error messages (e.g. "over-allocation on item X") and the
        // per-line currency for the currency-aware firm-total rollup.
        items: { select: { id: true, name: true, currency: true } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    // Per-indent scope. The @Roles guard on PATCH /:id/status only checks the
    // caller's role is one of SUPER_ADMIN/ADMIN/MANAGER/PROCUREMENT — it does
    // NOT stop an ADMIN of department A from driving department B's indent
    // through its state machine (cancel a paid indent, mark it RECEIVED, set a
    // refund outcome, etc.). Enforce the same ownership/department scope that
    // updateIndent/deleteIndent already use: SUPER_ADMIN + PROCUREMENT global,
    // ADMIN limited to administered depts, MANAGER/USER/LAB to indents they raised.
    this.assertIndentScope(currentUser, indent);

    const fromStatus = indent.status;
    // `let` not `const` — the QUOTATION_IN_PROGRESS → AWAITING_PAYMENT
    // branch may redirect this to READY_FOR_PAYMENT when both gates are
    // already valid at the firm quote (no bounce needed). The new step
    // gives procurement an explicit "pick payment method" stop before
    // the file lands with Finance.
    let toStatus = dto.status;

    // Retry-payment branch — payment failed on the vendor side (bank
    // reversed, gateway timeout, portal rejected). The CancelIndentModal
    // sets retryPayment=true; we override the destination to
    // AWAITING_PAYMENT and clear paid* fields further down so finance
    // gets a clean re-pay form. Only allowed from PAYMENT_DONE.
    const isRetryPayment = dto.retryPayment === true;
    const isReorderWithRefund = dto.reorderWithRefund === true;
    if (isRetryPayment) {
      if (fromStatus !== 'PAYMENT_DONE') {
        throw new BadRequestException(
          `Retry payment is only valid from PAYMENT_DONE (current: ${fromStatus}).`,
        );
      }
      if (!dto.cancellationReason?.trim()) {
        throw new BadRequestException(
          'A reason is required to retry payment (so finance + audit knows why the first attempt failed).',
        );
      }
      toStatus = 'AWAITING_PAYMENT';
    }

    // Cancellation guard — reason always required; refund block required
    // when cancelling a paid indent. Catches the previous silent flip
    // that left "money paid, no recovery plan" in the audit.
    const PAID_STATES = ['PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'];
    if (toStatus === 'CANCELLED' && !isRetryPayment) {
      if (!dto.cancellationReason?.trim()) {
        throw new BadRequestException('A reason is required to cancel.');
      }
      if (PAID_STATES.includes(fromStatus)) {
        // DISPUTED is allowed at initial cancel too — covers the case
        // where procurement cancels and ALREADY knows the vendor is
        // refusing (e.g. "we already shipped, no refund possible").
        // Without it, the only path was cancel-as-PENDING then immediately
        // transition to DISPUTED — two clicks for one event.
        const ok: any[] = ['PENDING', 'RECEIVED', 'WRITE_OFF', 'DISPUTED'];
        if (!dto.refundStatus || !ok.includes(dto.refundStatus)) {
          throw new BadRequestException(
            'Cancelling a paid indent requires a refund outcome (PENDING / RECEIVED / WRITE_OFF / DISPUTED).',
          );
        }
        // Conditionally-required fields per refund outcome (RECEIVED needs
        // amount + proof; WRITE_OFF / DISPUTED need notes). Shared with the
        // reorder-with-refund branch below.
        this.assertRefundDetailsValid(dto, Number(indent.grandTotal));
      }
    }

    // Re-order + chase refund — the paid vendor isn't delivering but the
    // project can't wait. Reopen to QUOTATION_IN_PROGRESS so procurement
    // re-quotes (same vendor or a new one) and re-pays, WHILE the original
    // payment's refund is tracked in parallel (chase-able via Update Refund).
    // Only valid from a paid state; requires a refund outcome like a cancel.
    // The original paid* fields are deliberately preserved (NOT cleared like
    // retryPayment) — the money is still out with the original vendor until
    // the refund lands.
    if (isReorderWithRefund) {
      if (!PAID_STATES.includes(fromStatus)) {
        throw new BadRequestException(
          `Re-order + refund is only valid on a paid indent (current: ${fromStatus}).`,
        );
      }
      if (!dto.cancellationReason?.trim()) {
        throw new BadRequestException(
          'A reason is required to re-order (so finance + audit knows why the original order failed).',
        );
      }
      const ok: any[] = ['PENDING', 'RECEIVED', 'WRITE_OFF', 'DISPUTED'];
      if (!dto.refundStatus || !ok.includes(dto.refundStatus)) {
        throw new BadRequestException(
          'Re-ordering with a refund requires a refund outcome (PENDING / RECEIVED / WRITE_OFF / DISPUTED).',
        );
      }
      this.assertRefundDetailsValid(dto, Number(indent.grandTotal));
      // Override the destination: back to procurement for a fresh quote.
      toStatus = 'QUOTATION_IN_PROGRESS';
    }

    // Validate transition. Skipped for reorder-with-refund, which is a guarded
    // special transition (paid → QUOTATION_IN_PROGRESS) not in the table —
    // same pattern as retryPayment overriding the destination to AWAITING_PAYMENT.
    if (!isReorderWithRefund) {
      const allowed = ALLOWED_TRANSITIONS[fromStatus];
      if (!allowed || !allowed.includes(toStatus)) {
        throw new BadRequestException(`Cannot transition from ${fromStatus} to ${toStatus}`);
      }
    }

    // PAYMENT_DONE → AWAITING_PAYMENT is only legitimate through the explicit
    // retry-payment flow (dto.retryPayment=true), which requires a reason and
    // clears the stale paid* fields below. The transition is in the table so
    // that flow can reach it, but a PLAIN status PATCH (retryPayment unset) would
    // re-queue an already-paid indent with its old transaction id + receipt still
    // attached — inviting a second mark-paid on money that was already sent.
    // Force the retry path instead.
    if (fromStatus === 'PAYMENT_DONE' && toStatus === 'AWAITING_PAYMENT' && !isRetryPayment) {
      throw new BadRequestException(
        'To send a paid indent back for payment, use Retry Payment — it requires a reason and clears the previous payment details so it can\'t be paid twice.',
      );
    }

    // Completion integrity — refuse to mark an indent RECEIVED while any of its
    // vendor orders is still AWAITING_PAYMENT (never paid). The rollup can
    // legitimately sit at PARTIALLY_RECEIVED when one order is delivered while
    // another is still awaiting payment (independent per-order clocks — see
    // deriveIndentRollupTarget's `some(RECEIVED)` branch). If the generic PATCH
    // were then allowed to force RECEIVED, the B5 vendor-order sync below would
    // flip that unpaid order to RECEIVED too — recording goods as received for
    // money never paid and erasing the liability from the finance queue. Make
    // the caller pay the order (→ received naturally) or cancel it (with a
    // reason) first. The rollup path can't hit this: deriveIndentRollupTarget
    // only returns RECEIVED when EVERY active order is already RECEIVED.
    if (toStatus === 'RECEIVED') {
      const unpaid = await this.prisma.vendorOrder.count({
        where: { indentId: id, status: VendorOrderStatus.AWAITING_PAYMENT },
      });
      if (unpaid > 0) {
        throw new BadRequestException(
          `Cannot mark ${indent.serialNo} received — ${unpaid} vendor order(s) are still awaiting payment. Pay or cancel them first; an unpaid order can't be received.`,
        );
      }
    }

    // Block moving out of PENDING unless all required approvals are done
    if (fromStatus === 'PENDING' && toStatus === 'APPROVED') {
      const needsCeo = ceoApprovalRequiredFor(Number(indent.grandTotal), indent.currency);
      const techOk = indent.techApprovalStatus === 'APPROVED';
      const ceoOk = needsCeo ? indent.ceoApprovalStatus === 'APPROVED' : true;
      if (!techOk || !ceoOk) {
        const missing = [];
        if (!techOk) missing.push('Tech');
        if (!ceoOk) missing.push('CEO');
        throw new BadRequestException(`Cannot approve — waiting for: ${missing.join(', ')} approval(s)`);
      }
    }

    // Build update data
    const updateData: any = {
      status: toStatus,
      currentHolder: STATUS_HOLDERS[toStatus] || toStatus,
      holderSince: new Date(),
    };
    // Set by the firm-price check below when the raiser's own signature is re-taken.
    let raiserResigned = false;

    // PO Sourcing Lock — runs when procurement tries to push the finalised
    // quotation to Finance. **Every** post-quotation push requires fresh
    // tech approval (and CEO if amount > threshold), even when the price
    // didn't change. Rationale: procurement's act of quoting — picking a
    // vendor, locking payment terms, finalising lead time — is itself a
    // material new event, not just a price tag. The admin's first approval
    // OK'd "yes, buy this thing for ~₹X"; the post-quote approval OK's
    // "yes, buy this thing, from THIS vendor, at THIS firm price".
    //
    // Implementation: validate that there's at least one vendor allocation,
    // then always bounce back for re-approval (resetting tech, and CEO when
    // applicable). Procurement re-pushes after the approvers re-sign.
    if (fromStatus === 'QUOTATION_IN_PROGRESS' && toStatus === 'AWAITING_PAYMENT') {
      // Resolve the active quotation FIRST — every subsequent sum we do
      // about "what procurement is contracted to pay" must be scoped to
      // the active quotation, not by `indentId` alone.
      //
      // Why this matters: when a quotation gets REJECTED and a new one is
      // drafted, the old quotation's VendorAllocation rows linger (we
      // intentionally keep them for audit history). Summing by indentId
      // alone double-counts: rejected vendor rows + active vendor rows.
      // That's what caused "item 2 allocated 3 but line qty is 2" when
      // the actual active-quotation allocation was just 2.
      const activeQuotation = await this.prisma.quotation.findFirst({
        where: { indentId: id, status: { in: ['DRAFT', 'SUBMITTED'] } },
        orderBy: { version: 'desc' },
        select: { id: true, grandTotal: true, items: { select: { indentItemId: true, qty: true, unitAmount: true, total: true } } },
      });

      // Guard: if there's no active (DRAFT/SUBMITTED) quotation but the indent
      // HAS had quotations before, they were all rejected/superseded. Finalising
      // here would fall back to summing allocations by indentId — which
      // resurrects the rejected quote's lingering vendor rows and bounces the
      // indent to PENDING with NO SUBMITTED quote (the zombie state: a firm
      // total the approver can't see and can't act on). Block it; procurement
      // must open a fresh quotation first. The indentId fallback below is
      // reserved for true legacy indents that never had a Quotation row.
      if (!activeQuotation) {
        const everQuoted = await this.prisma.quotation.count({
          where: { indentId: id },
        });
        if (everQuoted > 0) {
          throw new BadRequestException(
            'Cannot finalise — the previous quotation was rejected. Open the Quote panel to start a fresh quotation, add vendor allocations, then push to Finance.',
          );
        }
      }

      // Guard: procurement must have at least one vendor allocation
      // attached to the ACTIVE quotation before they can ask Finance to
      // pay. Allocations from rejected quotations don't count.
      const allocations = await this.prisma.vendorAllocation.findMany({
        where: activeQuotation
          ? { quotationId: activeQuotation.id, isAlternative: false }
          : { indentId: id, isAlternative: false }, // committed rows only; alternatives never finalise
        select: { total: true, indentItemId: true, allocatedQty: true, currency: true, vendorName: true, gstPercentage: true, shippingCost: true },
      });
      if (allocations.length === 0) {
        throw new BadRequestException(
          'Cannot finalise — no vendor allocations yet. Add at least one vendor allocation before pushing to Finance.',
        );
      }

      // Each vendor allocation carries its own currency now (a single item can
      // be sourced from vendors in different currencies). The firm price =
      // currency-aware roll of ACTIVE-quotation vendor allocations: uniform
      // currency → native sum; mixed → INR-normalised.
      const allocLines = (rows: { total?: any; currency?: string | null }[]) =>
        rows.map((a) => ({ total: a.total, currency: a.currency }));
      const allocRoll = this.itemsService.rollupTotals(allocLines(allocations));
      const allocSum = allocRoll.grandTotal;
      // Coherence check. The quotation grandTotal and the vendor allocation
      // sum must agree — they're two views of the same firm price.
      //
      // When they don't agree, we don't just refuse anymore (which used to
      // strand procurement with a "click Save Allocations to re-sync"
      // error and no clear path forward). Instead, auto-resync the
      // QuotationItem.total rows from the actual allocations + recompute
      // grandTotal in the same transaction. The result: finalise becomes
      // a single click even after legacy data drift.
      //
      // The one case where we still refuse: if a line is over-allocated
      // (allocated qty > line qty), we can't tell whether the line qty is
      // wrong or the allocation is. Procurement has to fix one explicitly.
      const quotationTotal = Number(activeQuotation?.grandTotal ?? 0);
      if (activeQuotation && quotationTotal > 0 && allocSum > 0 && Math.abs(quotationTotal - allocSum) > 0.01) {
        // Per-line allocation rollup so we can recompute QuotationItem totals
        // AND detect over-allocation. Vendor rows are currency-tagged so a
        // mixed-currency item rolls up to INR (not a meaningless raw sum).
        const perLineRollup = new Map<string, { qty: number; lines: { total: number; currency: string }[] }>();
        for (const a of allocations) {
          const r = perLineRollup.get(a.indentItemId) || { qty: 0, lines: [] };
          r.qty += Number(a.allocatedQty);
          r.lines.push({ total: Number(a.total ?? 0), currency: a.currency || 'INR' });
          perLineRollup.set(a.indentItemId, r);
        }

        // Over-allocation safety check.
        const overAllocated: string[] = [];
        for (const qi of activeQuotation.items) {
          const r = perLineRollup.get(qi.indentItemId);
          if (r && r.qty > Number(qi.qty) + 0.0001) {
            const name = indent.items?.find((it: any) => it.id === qi.indentItemId)?.name || qi.indentItemId.slice(0, 8);
            overAllocated.push(`"${name}" allocated ${r.qty} but line qty is ${qi.qty}`);
          }
        }
        if (overAllocated.length > 0) {
          throw new BadRequestException(
            `Cannot finalise — over-allocation: ${overAllocated.join('; ')}. Open the Quote panel, remove the extra vendor rows, then Finalise.`,
          );
        }

        // No over-allocation → safe to auto-resync. Walk every quotation line,
        // overwrite total + unitAmount from the alloc rollup (or zero them
        // when no allocations exist for that line). Collect per-line totals +
        // currency so the quotation grandTotal is rolled currency-aware.
        const resyncLines: { total: number; currency: string }[] = [];
        for (const qi of activeQuotation.items) {
          const r = perLineRollup.get(qi.indentItemId);
          const roll = r ? this.itemsService.rollupTotals(r.lines) : { grandTotal: 0, currency: 'INR' };
          const newTotal = roll.grandTotal;
          const newUnit = r && r.qty > 0 ? newTotal / r.qty : 0;
          resyncLines.push({ total: newTotal, currency: roll.currency });
          await this.prisma.quotationItem.update({
            where: { quotationId_indentItemId: { quotationId: activeQuotation.id, indentItemId: qi.indentItemId } },
            data: { unitAmount: newUnit, total: newTotal },
          });
          // Mirror the rolled currency onto the IndentItem so the line's
          // displayed currency matches its firm total (only when it actually
          // has vendor rows — untouched lines keep their requested currency).
          if (r) {
            await this.prisma.indentItem.update({
              where: { id: qi.indentItemId },
              data: { currency: roll.currency },
            });
          }
        }
        const newGrandTotal = this.itemsService.rollupTotals(resyncLines).grandTotal;
        await this.prisma.quotation.update({
          where: { id: activeQuotation.id },
          data: { grandTotal: newGrandTotal },
        });
      }
      // GST-INCLUSIVE firm total. allocSum/allocRoll above stay PRE-GST for the
      // quotation coherence check (quotation.grandTotal is pre-GST); the CEO gate
      // + indent.grandTotal below use the GST-inclusive roll instead, because GST
      // is real spend and by construction equals Σ VendorOrder.amount.
      const gstRoll = rollupWithVendorGst(
        allocations.map((a: any) => ({ vendorName: a.vendorName, total: a.total, currency: a.currency, gstPercentage: a.gstPercentage, shippingCost: a.shippingCost })),
      );
      const currentTotal = allocSum > 0
        ? gstRoll.grandTotal
        : Number(activeQuotation?.grandTotal ?? indent.grandTotal ?? 0);
      // The firm price's currency: when there are allocations it's the roll's
      // currency (INR when the lines span currencies, else the native one);
      // otherwise keep whatever the indent already carries.
      const currentCurrency = allocSum > 0 ? gstRoll.currency : (indent.currency || 'INR');
      const needsCeo = ceoApprovalRequiredFor(currentTotal, currentCurrency);

      // Keep indent.grandTotal + currency in sync with the firm price BEFORE we
      // run any bounce — otherwise downstream displays (My Indents, Approvals,
      // Finance) keep showing the stale "Price TBD" ₹0 even after the bounce
      // is recorded. Note: this is committed outside the inner transaction
      // below intentionally — we want the new total visible even if the
      // bounce returns 400.
      if (Number(indent.grandTotal) !== currentTotal || (indent.currency || 'INR') !== currentCurrency) {
        await this.prisma.indent.update({
          where: { id },
          data: { grandTotal: currentTotal, currency: currentCurrency },
        });
        indent.grandTotal = currentTotal as any;
        indent.currency = currentCurrency as any;
      }

      // Per-item allocation roll-up — drives both the under-allocation reason
      // check and the over-allocation user-assignment flow.
      // Active-quotation scoped: rejected/superseded quotation allocations
      // stay for audit history but must NOT count toward this finalise's
      // shortfall/over-allocation math. Same scoping pattern used by
      // getAllocations and the earlier rollup in this same method.
      const items = await this.prisma.indentItem.findMany({
        where: { indentId: id },
        select: { id: true, name: true, qty: true, originalQty: true, unit: true },
      });
      const activeQuotationForRollup = await this.prisma.quotation.findFirst({
        where: { indentId: id, status: { in: ['DRAFT', 'SUBMITTED'] } },
        orderBy: { version: 'desc' },
        select: { id: true },
      });
      const allocsByItem = await this.prisma.vendorAllocation.groupBy({
        by: ['indentItemId'],
        where: activeQuotationForRollup
          ? { quotationId: activeQuotationForRollup.id }
          : { indentId: id },
        _sum: { allocatedQty: true },
      });
      const allocMap = new Map<string, number>(allocsByItem.map(a => [a.indentItemId, Number(a._sum.allocatedQty ?? 0)]));
      const compareTo = (it: any) => Number(it.originalQty ?? it.qty);
      const shortfalls = items
        .map(it => ({ id: it.id, name: it.name, requested: compareTo(it), allocated: allocMap.get(it.id) ?? 0, unit: it.unit }))
        .filter(s => s.allocated < s.requested);
      const overages = items
        .map(it => ({ id: it.id, name: it.name, requested: compareTo(it), allocated: allocMap.get(it.id) ?? 0, unit: it.unit }))
        .filter(s => s.allocated > s.requested);

      // Under-allocation: reason is required (procurement is buying LESS than
      // user asked). Frontend prompts a reason modal before submitting.
      if (shortfalls.length > 0) {
        const reason = (dto.partialPurchaseReason || '').trim();
        if (!reason) {
          throw new BadRequestException(
            `Cannot finalise — ${shortfalls.length} item(s) are under-allocated and no reason was provided. Re-submit with partialPurchaseReason explaining the partial purchase to the requester.`,
          );
        }
      }

      // Over-allocation: procurement is buying MORE than the user asked
      // (over-buy to fill general stock). They must declare how much to
      // reserve for the original requester via userAssignments. Default
      // (no entry for an over-allocated item) = "only the originally
      // requested qty goes to the user, rest is general stock" — that's
      // the typical stock-up flow.
      const assignmentMap = new Map<string, number>(
        (dto.userAssignments || []).map(a => [a.indentItemId, Number(a.assignedToUserQty)]),
      );
      if (overages.length > 0) {
        for (const over of overages) {
          const explicit = assignmentMap.get(over.id);
          const finalAssigned = explicit !== undefined ? explicit : over.requested; // default: original-requested only
          // Persist the split on the IndentItem so the receive flow + claim
          // panel respect it. Capped at allocated (can't reserve more for the
          // user than what's actually being bought).
          await this.prisma.indentItem.update({
            where: { id: over.id },
            data: { assignedToUserQty: Math.min(finalAssigned, over.allocated) },
          });
        }
      }

      // Notify the requester + responsible persons — but only about what
      // affects THEM. Procurement's internal stock-up decisions (over-buying
      // to fill general inventory) are TMI for the requester as long as
      // they're getting at least what they originally asked for. The user
      // facing rule:
      //   - Short (allocated < requested AND assigned < requested): notify
      //     (they're getting less than asked, reason required).
      //   - Over but assigned >= requested: silent — they're getting their
      //     full ask (or bonus); procurement's stock-up isn't their concern.
      //   - Bonus (assigned > requested): friendly "you're getting extra".
      const requesterFacingOverages = overages.filter(o => {
        const assigned = assignmentMap.has(o.id) ? assignmentMap.get(o.id)! : o.requested;
        return assigned > o.requested; // only flag actual upside for the requester
      });
      const requesterFacingShortfalls = shortfalls; // all shortfalls matter

      if (requesterFacingShortfalls.length > 0 || requesterFacingOverages.length > 0) {
        const recipients = new Set<string>([indent.createdById]);
        const rps = await this.prisma.indentResponsiblePerson.findMany({ where: { indentId: id }, select: { userId: true }});
        for (const rp of rps) recipients.add(rp.userId);
        recipients.delete(currentUser.id);

        const shortLines = requesterFacingShortfalls.map(s => `${s.name}: ${s.allocated}/${s.requested} ${s.unit || ''}`).join('; ');
        const bonusLines = requesterFacingOverages.map(o => {
          const assigned = assignmentMap.has(o.id) ? assignmentMap.get(o.id)! : o.requested;
          return `${o.name}: ${assigned} ${o.unit || ''} reserved for you (asked ${o.requested})`;
        }).join('; ');
        const reason = (dto.partialPurchaseReason || '').trim();
        const messageParts: string[] = [];
        if (requesterFacingShortfalls.length > 0) messageParts.push(`${shortLines}. Reason: ${reason}.`);
        if (requesterFacingOverages.length > 0) messageParts.push(`You're getting a bit extra — ${bonusLines}.`);

        const title = requesterFacingShortfalls.length > 0 ? `Ordering less than requested — ${indent.serialNo}` : `You're getting extra — ${indent.serialNo}`;
        await this.notificationsService.createManyNotifications(
          [...recipients].map((uid) => ({
            userId: uid,
            type: requesterFacingShortfalls.length > 0 ? ('WARNING' as const) : ('INFO' as const),
            title,
            message: messageParts.join(' '),
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
        );
      }

      // The requester (and responsible persons) hear that the firm price is in
      // — but from ONE notice. This used to fire before the bounce check and
      // say "It's moving on for approval": false when the price needed no
      // re-approval (it goes straight to payment), and doubled up with the
      // bounce path's own "Waiting on approval" when it did. The bounce path
      // tells them itself; this runs only when the indent moves straight on.
      // The quoted amount is intentionally NOT shown to the requester — the
      // negotiated price is approver/finance business.
      const tellRequesterPriced = async () => {
        const quoteRecipients = new Set<string>();
        if (indent.createdById !== currentUser.id) quoteRecipients.add(indent.createdById);
        for (const rp of indent.responsiblePersons) {
          if (rp.userId !== currentUser.id) quoteRecipients.add(rp.userId);
        }
        await this.notificationsService.createManyNotifications(
          [...quoteRecipients].map((uid) => ({
            userId: uid,
            type: 'INFO' as const,
            title: `Pricing finalised — ${indent.serialNo}`,
            message: `Purchasing has locked in the final pricing for ${indent.serialNo}. It's moving on to payment.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
        );
      };

      // toFixed(2) compare so Decimal vs number doesn't false-positive.
      const sameAmount = (snapshot: any) =>
        snapshot != null && Number(snapshot).toFixed(2) === currentTotal.toFixed(2);

      // Every quote completion forces a fresh tech re-approval at the firm
      // quote — even if the amount happens to match the original estimate.
      // We achieve this by treating the *first* completion (when the tech
      // snapshot was set at create-time, not post-quote) as ALWAYS stale.
      // A snapshot is "post-quote-valid" only if it was set while the
      // indent was already in QUOTATION_IN_PROGRESS — i.e. by the previous
      // bounce + re-approval cycle. We detect that via the most recent tech
      // approval log entry: if it predates the entry into QUOTATION_IN_PROGRESS,
      // it's the pre-quote approval and must be re-asked.
      const lastQuotationEntry = await this.prisma.indentStatusLog.findFirst({
        where: { indentId: id, toStatus: 'QUOTATION_IN_PROGRESS' },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      });
      const techApprovedPostQuote = !!(
        indent.techApprovedAt &&
        lastQuotationEntry &&
        indent.techApprovedAt > lastQuotationEntry.createdAt
      );

      let techStillValid =
        indent.techApprovalStatus === 'APPROVED' &&
        sameAmount(indent.techApprovedAtAmount) &&
        techApprovedPostQuote;
      let ceoStillValid = needsCeo
        ? indent.ceoApprovalStatus === 'APPROVED' &&
          !!indent.ceoApprovedById &&
          sameAmount(indent.ceoApprovedAtAmount) &&
          // Same rule for CEO when needed: must have approved post-quote
          !!(indent.ceoApprovedAt && lastQuotationEntry && indent.ceoApprovedAt > lastQuotationEntry.createdAt)
        : true;

      // An indent raised by its own approver re-signs at the firm price rather
      // than bouncing to a queue only the raiser could clear. The stamp goes
      // into whichever write wins below, so the recorded amount is the firm
      // one the PO-sourcing gate checks against.
      const raiserSigns = await loadRaiserApproval(this.prisma, indent.createdById, indent.departmentId);
      const raiserResigns = {
        tech: !techStillValid && raiserSigns.tech,
        ceo: !ceoStillValid && raiserSigns.ceo,
      };
      const raiserStamp = raiserApprovalStamp(raiserResigns, indent.createdById, currentTotal);
      if (raiserResigns.tech) techStillValid = true;
      if (raiserResigns.ceo) ceoStillValid = true;
      raiserResigned = raiserResigns.tech || raiserResigns.ceo;
      Object.assign(updateData, raiserStamp);

      if (!techStillValid || !ceoStillValid) {
        const resetMessages: string[] = [];
        await this.prisma.$transaction(async (tx) => {
          // Procurement has explicitly pushed for re-approval — promote the
          // active quotation from DRAFT to SUBMITTED. This is the signal the
          // approvers' UI uses to start showing the firm quote: a DRAFT means
          // procurement is still iterating (hide from approvers), SUBMITTED
          // means "this is the firm quote, please act on it."
          if (activeQuotation) {
            await tx.quotation.updateMany({
              where: { indentId: id, status: 'DRAFT' },
              data: { status: 'SUBMITTED', submittedAt: new Date(), submittedById: currentUser.id },
            });
          }
          const updateData: any = {
            status: 'PENDING',
            currentHolder: 'Pending Approvals',
            holderSince: new Date(),
            ...raiserStamp,
          };
          if (!techStillValid) {
            updateData.techApprovalStatus = 'PENDING';
            updateData.techApprovedById = null;
            updateData.techApprovedAt = null;
            updateData.techApprovedAtAmount = null;
            resetMessages.push('Tech');
          }
          if (!ceoStillValid) {
            updateData.ceoApprovalStatus = 'PENDING';
            updateData.ceoApprovedById = null;
            updateData.ceoApprovedAt = null;
            updateData.ceoApprovedAtAmount = null;
            resetMessages.push('CEO');
          }
          await tx.indent.update({ where: { id }, data: updateData });
          if (raiserResigned) {
            await this.approvalHistory.logAction(tx, 'INDENT', id, 'AUTO_APPROVED', null, `${RAISER_APPROVAL_NOTE} Re-signed at the final price.`);
          }
          await tx.indentStatusLog.create({
            data: {
              indentId: id,
              fromStatus: 'QUOTATION_IN_PROGRESS',
              toStatus: 'PENDING',
              changedById: currentUser.id,
              notes: `Quotation finalised at ₹${currentTotal.toLocaleString()} — ${resetMessages.join(' + ')} approval required at the firm price.`,
            },
          });

          // Re-notify the relevant approvers. Tech goes to dept admins; CEO
          // goes to super-admins. Track everyone who got a targeted approver
          // ping so the FYI below can skip them — a user who is BOTH an
          // approver and an RP/requester on this indent would otherwise get
          // two notifications for the same bounce (the actionable WARNING
          // already tells them it's gated).
          const approverPinged = new Set<string>();
          if (!techStillValid) {
            const deptAdmins = await tx.adminDepartment.findMany({
              where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId },
              select: { userId: true },
            });
            for (const ad of deptAdmins) approverPinged.add(ad.userId);
            await this.notificationsService.createManyNotifications(
              deptAdmins.map((ad: { userId: string }) => ({
                userId: ad.userId,
                type: 'WARNING' as const,
                title: `Approval needed again — ${indent.serialNo}`,
                message: `Final price is ${fmtMoney(currentTotal, indent.currency)}. Re-confirm at that price to move it to payment.`,
                relatedEntityId: id,
                relatedEntityType: 'INDENT',
              })),
              tx,
            );
          }
          if (!ceoStillValid) {
            const ceos = await tx.user.findMany({ where: { role: UserRole.SUPER_ADMIN }, select: { id: true } });
            for (const c of ceos) approverPinged.add(c.id);
            await this.notificationsService.createManyNotifications(
              ceos.map((ceo: { id: string }) => ({
                userId: ceo.id,
                type: 'WARNING' as const,
                title: `Approval needed again — ${indent.serialNo}`,
                message: `Final price is ${fmtMoney(currentTotal, indent.currency)} — over the ${fmtMoney(CEO_APPROVAL_THRESHOLD(), 'INR')} mark. Re-confirm to move it to payment.`,
                relatedEntityId: id,
                relatedEntityType: 'INDENT',
              })),
              tx,
            );
          }

          // Tell the requester + responsible persons that re-approval is
          // gating their indent now. The throw below means the main
          // post-transition notification block at the end of this
          // function never runs, so this is the requester's only signal
          // that something happened. Skip the actor AND anyone who just got a
          // targeted approver ping above — they already know it's gated, so a
          // second FYI is pure noise for dual-role users.
          const bounceRecipients = new Set<string>();
          if (indent.createdById !== currentUser.id && !approverPinged.has(indent.createdById)) bounceRecipients.add(indent.createdById);
          for (const rp of indent.responsiblePersons) {
            if (rp.userId !== currentUser.id && !approverPinged.has(rp.userId)) bounceRecipients.add(rp.userId);
          }
          await this.notificationsService.createManyNotifications(
            [...bounceRecipients].map((uid) => ({
              userId: uid,
              type: 'INFO' as const,
              title: `Waiting on approval — ${indent.serialNo}`,
              message: `The final price is set — ${resetMessages.join(' and ')} re-approval is needed before ${indent.serialNo} can move to payment.`,
              relatedEntityId: id,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        });

        throw new BadRequestException(
          `Indent moved back for ${resetMessages.join(' + ')} re-approval at the finalised quote of ₹${currentTotal.toLocaleString()}.`,
        );
      }

      await tellRequesterPriced();

      // No bounce required — both gates are already valid at the firm
      // price. Procurement is asking to "Submit for Budget" but the new
      // flow inserts an explicit handoff step: indent lands on
      // READY_FOR_PAYMENT (still with procurement) so they pick the
      // payment method (online / wire / cheque / cash / other) and add
      // any banking details Finance needs. Procurement then clicks
      // "Send to Finance" which transitions to AWAITING_PAYMENT.
      //
      // The post-approval bounce path (checkAndAutoTransition →
      // previouslyQuoted branch) also lands on READY_FOR_PAYMENT, so
      // both arrival routes converge on the same handoff stage.
      toStatus = 'READY_FOR_PAYMENT';
      // CRITICAL: updateData.status was captured from `toStatus` far above
      // (still 'AWAITING_PAYMENT' at that point), so reassigning `toStatus`
      // alone left the ROW saved as AWAITING_PAYMENT while the status log
      // recorded READY_FOR_PAYMENT. The indent then had no vendor orders,
      // grandTotal != Σ VendorOrder.amount, and `send-to-finance` — which
      // requires READY_FOR_PAYMENT — became permanently unreachable, so the
      // whole per-vendor payment/refund/receipt path was bypassed and the
      // money was stranded. Keep the row in step with the decision.
      updateData.status = toStatus;
      updateData.currentHolder = 'Procurement Team';
      updateData.holderSince = new Date();
    }

    // Set vendor holder if vendor info exists
    if (toStatus === 'ORDERED' || toStatus === 'IN_TRANSIT') {
      if (indent.vendorName) {
        updateData.currentHolder = `Vendor: ${indent.vendorName}`;
      }
    }

    // Set approval fields
    if (toStatus === 'APPROVED' && !indent.approvedById) {
      updateData.approvedById = currentUser.id;
      updateData.approvedAt = new Date();
    }

    // Set vendor/delivery info from dto if provided
    if (dto.vendorName) updateData.vendorName = dto.vendorName;
    if (dto.vendorContact) updateData.vendorContact = dto.vendorContact;
    if (dto.expectedDeliveryHasTime !== undefined) {
      updateData.expectedDeliveryHasTime = dto.expectedDeliveryHasTime;
    }
    if (dto.expectedDeliveryDate) {
      const ed = new Date(dto.expectedDeliveryDate);
      // Reject dates in the past — eliminates "indent is overdue from 2020"
      // garbage on the dashboard. Today itself is allowed (compared by IST day).
      if (!Number.isFinite(ed.getTime())) {
        throw new BadRequestException('expectedDeliveryDate is not a valid date.');
      }
      if (isBeforeTodayIST(ed)) {
        throw new BadRequestException('expectedDeliveryDate cannot be in the past.');
      }
      updateData.expectedDeliveryDate = ed;
    }
    if (dto.cancellationReason) updateData.cancellationReason = dto.cancellationReason;
    if (dto.notes) updateData.cancellationReason = dto.notes; // reuse for rejection reason too

    if (toStatus === 'RECEIVED') {
      updateData.actualDeliveryDate = new Date();
    }

    // Retry-payment: clear paid* so finance gets a fresh Mark-as-Paid
    // form. The previous attempt isn't lost — it's preserved in the
    // ApprovalHistory PAYMENT_RETRIED entry we log inside the transaction.
    if (isRetryPayment) {
      updateData.paidAt = null;
      updateData.paidById = null;
      updateData.paymentTransactionId = null;
      updateData.paymentReceiptPath = null;
    }

    // Re-order + refund: the indent goes back to procurement for a fresh
    // quote, so wipe the stale finance-handoff metadata (the next
    // sendToFinance rebuilds it) — mirrors reopenQuotation. The original
    // paid* fields are deliberately KEPT: the money is still out with the
    // first vendor until the refund lands, and the refund-tracking UI + the
    // CancelIndentModal's "paid" banner read them.
    if (isReorderWithRefund) {
      updateData.paymentMethod = null;
      updateData.paymentMethodNotes = null;
      updateData.paymentHandoffById = null;
      updateData.paymentHandoffAt = null;
    }

    // Cancel-with-refund (and reorder-with-refund): persist the refund fields
    // collected by the CancelIndentModal. Both stamp the same fields — a
    // cancel ends the indent at CANCELLED, a reorder reopens it to
    // QUOTATION_IN_PROGRESS — but in both cases the original payment's refund
    // is now being tracked. Only stamped when fromStatus was paid+.
    const isCancelWithRefund =
      toStatus === 'CANCELLED' &&
      !isRetryPayment &&
      PAID_STATES.includes(fromStatus) &&
      !!dto.refundStatus;
    if (isCancelWithRefund || isReorderWithRefund) {
      updateData.refundStatus = dto.refundStatus;
      if (dto.refundExpectedDate) updateData.refundExpectedDate = new Date(dto.refundExpectedDate);
      if (dto.refundExpectedAmount != null) updateData.refundExpectedAmount = dto.refundExpectedAmount;
      if (dto.refundReceivedDate) updateData.refundReceivedDate = new Date(dto.refundReceivedDate);
      if (dto.refundReceivedAmount != null) updateData.refundReceivedAmount = dto.refundReceivedAmount;
      if (dto.refundTransactionId) updateData.refundTransactionId = dto.refundTransactionId;
      if (dto.refundNotes) updateData.refundNotes = dto.refundNotes;
      updateData.refundUpdatedById = currentUser.id;
      updateData.refundUpdatedAt = new Date();
    }

    return this.prisma.$transaction(async (tx) => {
      // ATOMIC CLAIM for the transition. We use updateMany with a `status:
      // fromStatus` guard so two concurrent callers can't both win the same
      // transition — Postgres row-locks the indent during UPDATE, so the
      // loser sees count=0 and bails out. This matters MOST for the move to
      // RECEIVED (the stock-in branch below): without it, two paths could
      // both read status=ORDERED, both do stock-in, and both flip to
      // RECEIVED — inflating inventory 2×. With it, only the first wins.
      const claim = await tx.indent.updateMany({
        where: { id, status: fromStatus },
        data: updateData,
      });
      if (claim.count === 0) {
        // Someone else already moved this indent — likely a parallel receive
        // or a stale UI re-submit. Refuse cleanly instead of silently
        // double-acting.
        throw new BadRequestException(
          `Indent ${indent.serialNo} is no longer in ${fromStatus} — refresh and try again.`,
        );
      }
      if (raiserResigned) {
        await this.approvalHistory.logAction(tx, 'INDENT', id, 'AUTO_APPROVED', null, `${RAISER_APPROVAL_NOTE} Re-signed at the final price.`);
      }
      const updated = await tx.indent.findUnique({ where: { id } });
      if (!updated) throw new NotFoundException('Indent not found');

      // B5: when an indent is completed via the generic status PATCH (rather
      // than the per-vendor receive flow), make its vendor-order headers agree —
      // an indent must not read RECEIVED while its orders still say
      // ORDERED/IN_TRANSIT. No-op for allocation-free indents (no vendor orders).
      // VendorAllocation.receivedQty/actualDeliveryDate are deliberately left to
      // the inventory shelf flow (the intentional 2-step receive design).
      if (toStatus === 'RECEIVED') {
        await tx.vendorOrder.updateMany({
          where: { indentId: id, status: { notIn: [VendorOrderStatus.CANCELLED, VendorOrderStatus.RECEIVED] } },
          data: { status: VendorOrderStatus.RECEIVED, actualDeliveryDate: new Date() },
        });
      }

      // Per-vendor refund seeding: every vendor order that actually took money
      // (PAID or beyond) gets its own refund block in its OWN currency — the
      // expected-back is that vendor's order amount, never an INR rollup. This
      // is exactly what the per-vendor "Update refund" modal then chases, so a
      // mixed-currency basket (e.g. 70 USD + 50 EUR) is recovered in USD and
      // EUR independently — no INR collapse, no FX-drift mismatch. The
      // indent-level refund* fields (set in updateData above) remain the INR
      // rollup for the Refunds queue headline only.
      if (isCancelWithRefund || isReorderWithRefund) {
        const PAID_VO: VendorOrderStatus[] = [
          VendorOrderStatus.PAID, VendorOrderStatus.ORDERED, VendorOrderStatus.IN_TRANSIT, VendorOrderStatus.RECEIVED,
        ];
        const paidOrders = await tx.vendorOrder.findMany({
          where: { indentId: id, status: { in: PAID_VO } },
        });
        for (const vo of paidOrders) {
          const voData: any = {
            refundStatus: dto.refundStatus,
            refundExpectedAmount: Number(vo.amount),
            refundUpdatedById: currentUser.id,
            refundUpdatedAt: new Date(),
          };
          if (dto.refundExpectedDate) voData.refundExpectedDate = new Date(dto.refundExpectedDate);
          if (dto.refundStatus === 'RECEIVED') {
            voData.refundReceivedAmount = Number(vo.amount);
            voData.refundReceivedDate = dto.refundReceivedDate ? new Date(dto.refundReceivedDate) : new Date();
            if (dto.refundTransactionId) voData.refundTransactionId = dto.refundTransactionId;
          }
          if (dto.refundNotes) voData.refundNotes = dto.refundNotes;
          await tx.vendorOrder.update({ where: { id: vo.id }, data: voData });
        }
      }

      // Cancellation cleanup: any component request that was waiting on this
      // back-order indent now has a dangling link. Clear it and notify the
      // requestor so they can re-raise if they still need the items.
      //
      // Tone tweak: when the indent's cancellation has an active refund
      // chase attached (PENDING/DISPUTED), the requester sees a softer
      // "finance is chasing the refund — talk to procurement before
      // re-raising" rather than "raise a new request now". Two reasons:
      //   - Premature re-raising creates a duplicate purchase that
      //     finance will be reluctant to greenlight while the previous
      //     refund is still in flight.
      //   - The "your refund is being chased" signal needs to reach the
      //     requester so they don't think the money is just gone.
      if (toStatus === 'CANCELLED') {
        const linkedRequests = await tx.componentRequest.findMany({
          where: { backorderIndentId: id, qtyShortfall: { gt: 0 } },
          include: { inventoryItem: true },
        });
        const refundActive = isCancelWithRefund &&
          (dto.refundStatus === 'PENDING' || dto.refundStatus === 'DISPUTED');
        await this.notificationsService.createManyNotifications(
          linkedRequests.map((lr: any) => {
            const baseMsg = `The order we placed to cover your remaining ${lr.qtyShortfall} ${lr.inventoryItem?.name || 'item(s)'} (indent ${indent.serialNo}) was cancelled.`;
            const tailMsg = refundActive
              ? ` We're chasing a refund — check with Purchasing before re-ordering so we don't double up.`
              : ` Raise a new request if you still need them.`;
            return {
              userId: lr.createdById,
              type: 'WARNING' as const,
              title: `Order cancelled — ${lr.serialNo}`,
              message: baseMsg + tailMsg,
              relatedEntityId: lr.id,
              relatedEntityType: 'COMPONENT_REQUEST',
            };
          }),
          tx,
        );
        await tx.componentRequest.updateMany({
          where: { backorderIndentId: id },
          data: { qtyShortfall: 0, backorderIndentId: null },
        });
      }

      // Receipt → notify inventory clerks. The actual stock-in (creating /
      // incrementing InventoryItem rows + logging StockIn events) happens
      // separately when the inventory clerk uses the "Receive from
      // Procurement" modal — they're the ones who physically verify the
      // shipment before shelving. Earlier this code path also did the
      // stock-in, which conflicted with the modal's flow (modal would 400
      // because the items had already been auto-shelved). Split now:
      //   - updateStatus(RECEIVED): status flip + notification (here)
      //   - inventoryStockService.receiveFromIndent: actual stock-in
      if (toStatus === 'RECEIVED' && fromStatus !== 'RECEIVED') {
        // Procurement's "Mark Received" ENDS their cycle: they physically took
        // delivery from the vendor. This flips the indent to RECEIVED and pings
        // inventory to verify + shelf — it does NOT shelf stock itself. The
        // actual stock-in happens next, when an inventory clerk uses "Receive
        // from Procurement" (inventoryStockService.receiveFromIndent), which
        // then notifies the requester / BOM raiser their items are claimable.
        //
        // This is intentionally the SAME trigger for both legacy and
        // vendor-allocation indents: marking RECEIVED is what surfaces the
        // indent for shelving + fires the notification. The shelf step is built
        // to run AFTER this flip — receivePerVendor no-ops an already-RECEIVED
        // status, gates re-receives on the STOCK_IN side-effect (not status),
        // and the receive modal keeps a split indent in its queue while any
        // allocation is still pending (isReceivable). So flipping RECEIVED
        // first strands no stock.
        //
        // (Earlier this path threw while any operational allocation lacked a
        // delivery date — but only inventory's shelf sets that date, so it made
        // procurement's cycle-ending receive impossible for vendor-order
        // indents. Removed: it inverted the intended procurement → inventory
        // hand-off.)
        const items = await tx.indentItem.findMany({
          where: { indentId: id },
          select: { id: true },
        });

        // Notify inventory staff so they verify and shelf the items.
        // Tag with the distinct 'INDENT_RECEIVED_INVENTORY' subtype so the
        // notification page can deep-link the clerk straight into the
        // "Receive from Procurement" modal with this indent pre-selected.
        // Plain 'INDENT' would route them to the generic indent timeline
        // instead — wrong step for the shelf-items action they need to take.
        const inventoryStaff = await tx.user.findMany({ where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null } });
        await this.notificationsService.createManyNotifications(
          inventoryStaff.map((staff: { id: string }) => ({
            userId: staff.id,
            type: 'INFO' as const,
            title: `Ready to shelve — ${indent.serialNo}`,
            message: `${items.length} item${items.length === 1 ? '' : 's'} from ${indent.vendorName || 'the vendor'} marked received. Verify and add to stock.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT_RECEIVED_INVENTORY',
          })),
          tx,
        );

        // Notify any users whose back-ordered shortfalls this indent fulfils.
        // They'll see a notification with Claim/Decline actions tied to their request.
        // One row per request (a user with several back-orders gets one per
        // request — createMany inserts every row, only the existence-check is deduped).
        const backorderRequests = await tx.componentRequest.findMany({
          where: { backorderIndentId: id, qtyShortfall: { gt: 0 } },
          include: { inventoryItem: true },
        });
        await this.notificationsService.createManyNotifications(
          backorderRequests.map((br: any) => ({
            userId: br.createdById,
            type: 'INFO' as const,
            title: `Your items are in stock — ${br.serialNo}`,
            message: `${br.qtyShortfall} × ${br.inventoryItem?.name || 'item'} you were waiting on ${br.qtyShortfall === 1 ? 'is' : 'are'} in stock. Claim or decline.`,
            relatedEntityId: br.id,
            relatedEntityType: 'COMPONENT_REQUEST_BACKORDER',
          })),
          tx,
        );
      }

      // Log to timeline
      await tx.indentStatusLog.create({
        data: {
          indentId: id,
          fromStatus,
          toStatus,
          changedById: currentUser.id,
          // Note text is the STATUS_DESCRIPTIONS sentence directly — no
          // "Status changed to..." prefix, which produced the awkward
          // "Status changed to Sent to finance for payment" in timelines.
          notes: dto.notes || (STATUS_DESCRIPTIONS[toStatus] || toStatus),
        },
      });

      await this.approvalHistory.logAction(
        tx, 'INDENT', id, `STATUS_${fromStatus}_TO_${toStatus}`, currentUser.id, dto.notes
      );

      // Extra granular event for the timeline modal so finance + procurement
      // can see "retry payment" and "cancel with refund" at a glance,
      // distinct from the generic STATUS_X_TO_Y noise.
      if (isRetryPayment) {
        // Re-open the PER-VENDOR orders too. When payment happened through
        // markVendorOrderPaid the vendor orders are PAID; clearing only the
        // indent-level paid* fields (further up) left finance nothing to
        // re-pay — per-vendor mark-paid refused with "its order is PAID,
        // expected AWAITING_PAYMENT" and indent-level mark-paid refused with
        // "has N vendor orders — pay each one individually", so the indent was
        // stuck unpayable by BOTH routes. (v1 had this reset; the restructure
        // dropped it.) Orders already past payment (ORDERED / IN_TRANSIT /
        // RECEIVED) are deliberately left alone: retry is for a bounced
        // payment, not for unwinding an order that was actually placed.
        await tx.vendorOrder.updateMany({
          where: { indentId: id, status: VendorOrderStatus.PAID },
          data: {
            status: VendorOrderStatus.AWAITING_PAYMENT,
            paidAt: null,
            paidById: null,
            paymentTransactionId: null,
            paymentReceiptPath: null,
          },
        });

        const priorTxn = indent.paymentTransactionId ? ` (prior txn ${indent.paymentTransactionId})` : '';
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, 'PAYMENT_RETRIED', currentUser.id,
          `Re-sent to Finance for payment — previous attempt failed${priorTxn}. Reason: ${dto.cancellationReason || ''}`.trim(),
        );
        // Notify Finance to re-pay.
        const financeUsers = await tx.user.findMany({
          where: { role: { in: [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE] }, deletedAt: null },
          select: { id: true },
        });
        await this.notificationsService.createManyNotifications(
          financeUsers.map((f: { id: string }) => ({
            userId: f.id,
            type: 'WARNING' as const,
            title: `Payment needed again — ${indent.serialNo}`,
            message: `The earlier payment on ${indent.serialNo} didn't go through${dto.cancellationReason ? ` (${dto.cancellationReason})` : ''}. Please pay it again.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }
      if (isCancelWithRefund) {
        const amt = dto.refundStatus === 'RECEIVED'
          ? dto.refundReceivedAmount
          : dto.refundExpectedAmount ?? Number(indent.grandTotal);
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, `CANCELLED_WITH_REFUND_${dto.refundStatus}`, currentUser.id,
          `Cancelled — refund ${dto.refundStatus?.toLowerCase()} (₹${Number(amt || 0).toLocaleString('en-IN')}). Reason: ${dto.cancellationReason || ''}`.trim(),
        );
        // Notify finance so they can chase / verify refund. DISPUTED needs
        // distinct framing — "chase" undersells it; finance should know
        // this is contested and may need escalation.
        if (dto.refundStatus === 'PENDING' || dto.refundStatus === 'DISPUTED') {
          const isDisputed = dto.refundStatus === 'DISPUTED';
          const financeUsers = await tx.user.findMany({
            where: { role: { in: [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE] }, deletedAt: null },
            select: { id: true },
          });
          const vendor = indent.vendorName || 'vendor';
          const amtStr = fmtMoney(amt || 0, indent.currency);
          await this.notificationsService.createManyNotifications(
            financeUsers.map((f: { id: string }) => ({
              userId: f.id,
              type: 'WARNING' as const,
              title: isDisputed
                ? `Disputed refund — ${indent.serialNo}`
                : `Refund to chase — ${indent.serialNo}`,
              message: isDisputed
                ? `${indent.serialNo} was cancelled. ${vendor} is contesting the ${amtStr} refund — it may need escalating.${dto.refundNotes ? ' Notes: ' + dto.refundNotes : ''}`
                : `${indent.serialNo} was cancelled. A ${amtStr} refund is still due from ${vendor} — please chase it.`,
              relatedEntityId: id,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        }
      }

      // Re-order + chase refund — log the dual action and ping the two
      // parties who must act: procurement (re-quote the items) and finance
      // (chase the original payment's refund). Mirrors the cancel-with-refund
      // notifications but framed as "re-ordering, money chased in parallel".
      if (isReorderWithRefund) {
        const amt = dto.refundStatus === 'RECEIVED'
          ? dto.refundReceivedAmount
          : dto.refundExpectedAmount ?? Number(indent.grandTotal);
        await this.approvalHistory.logAction(
          tx, 'INDENT', id, `REORDER_WITH_REFUND_${dto.refundStatus}`, currentUser.id,
          `Re-ordering — reopened for re-quote; original payment's refund ${String(dto.refundStatus).toLowerCase()} (₹${Number(amt || 0).toLocaleString('en-IN')}). Reason: ${dto.cancellationReason || ''}`.trim(),
        );
        // Procurement: the indent is back in their queue to re-quote.
        const procurement = await tx.user.findMany({
          where: { role: UserRole.PROCUREMENT, deletedAt: null },
          select: { id: true },
        });
        await this.notificationsService.createManyNotifications(
          procurement
            .filter((p: { id: string }) => p.id !== currentUser.id)
            .map((p: { id: string }) => ({
              userId: p.id,
              type: 'WARNING' as const,
              title: `Needs re-ordering — ${indent.serialNo}`,
              message: `Back in your queue — the paid vendor isn't delivering. Re-quote and resubmit; Finance is chasing the refund separately.`,
              relatedEntityId: id,
              relatedEntityType: 'INDENT',
            })),
          tx,
        );
        // Finance: chase the original refund (only meaningful while it's
        // still open — PENDING / DISPUTED).
        if (dto.refundStatus === 'PENDING' || dto.refundStatus === 'DISPUTED') {
          const isDisputed = dto.refundStatus === 'DISPUTED';
          const financeUsers = await tx.user.findMany({
            where: { role: { in: [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE] }, deletedAt: null },
            select: { id: true },
          });
          const vendor = indent.vendorName || 'vendor';
          const amtStr = fmtMoney(amt || 0, indent.currency);
          await this.notificationsService.createManyNotifications(
            financeUsers.map((f: { id: string }) => ({
              userId: f.id,
              type: 'WARNING' as const,
              title: isDisputed
                ? `Disputed refund — ${indent.serialNo}`
                : `Refund to chase — ${indent.serialNo}`,
              message: isDisputed
                ? `${indent.serialNo} is being re-ordered. ${vendor} is contesting the ${amtStr} refund — it may need escalating.${dto.refundNotes ? ' Notes: ' + dto.refundNotes : ''}`
                : `${indent.serialNo} is being re-ordered. A ${amtStr} refund is still due from ${vendor} — please chase it in parallel.`,
              relatedEntityId: id,
              relatedEntityType: 'INDENT',
            })),
            tx,
          );
        }
      }

      // Send notifications
      const description = STATUS_DESCRIPTIONS[toStatus] || toStatus;

      // Build a richer cancel-message body: the reason the requester typed
      // should travel with the notification — otherwise the recipient just
      // sees "Indent cancelled" and has to drill in to find out why. Same
      // text used across requester / RPs / approvers / manager below so
      // everybody gets the same story.
      const cancelSuffix = (toStatus === 'CANCELLED' && dto.cancellationReason)
        ? ` Reason: ${dto.cancellationReason}`
        : '';
      const retrySuffix = (isRetryPayment && dto.cancellationReason)
        ? ` Reason: ${dto.cancellationReason}`
        : '';
      const reorderSuffix = (isReorderWithRefund && dto.cancellationReason)
        ? ` Being re-ordered to keep the project moving — refund chased in parallel. Reason: ${dto.cancellationReason}`
        : '';

      // Always notify the requestor. On RECEIVED we tag the notification with
      // a dedicated type so the frontend can render a "Request Component" CTA
      // — without that, the requester gets a status-pip notification with no
      // way to act on it, and ends up hunting for the item in the inventory
      // table just to claim what they already raised an indent for.
      if (indent.createdById !== currentUser.id) {
        const isReceived = toStatus === 'RECEIVED';
        await this.notificationsService.createNotification({
          userId: indent.createdById,
          type: toStatus === 'REJECTED' || toStatus === 'CANCELLED' ? 'WARNING' : 'INFO',
          title: `Indent ${indent.serialNo} — ${statusLabel(toStatus)}`,
          // Marked received is not yet on the shelf: Inventory books it in next,
          // and THAT step tells them it can be claimed (inventory-stock
          // service). "Click below to claim" here sent people to claim stock
          // that did not exist yet, and BOM requesters later heard the opposite.
          message: isReceived
            ? `Your indent ${indent.serialNo} has arrived. Inventory is adding it to stock — you'll be told when you can claim it.`
            : `Your indent ${indent.serialNo}: ${description}${cancelSuffix}${retrySuffix}${reorderSuffix}`,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        }, tx);
      }

      // Notify responsible persons. Same RECEIVED special-case as the
      // requester — RPs are eligible claimants too (per my-claims logic).
      const rpReceived = toStatus === 'RECEIVED';
      await this.notificationsService.createManyNotifications(
        indent.responsiblePersons
          .filter((rp: any) => rp.userId !== currentUser.id && rp.userId !== indent.createdById)
          .map((rp: any) => ({
            userId: rp.userId,
            type: 'INFO' as const,
            title: rpReceived
              ? `Indent ${indent.serialNo} — received`
              : `Indent ${indent.serialNo} — ${statusLabel(toStatus)}`,
            message: rpReceived
              ? `${indent.serialNo} has arrived. Inventory is adding it to stock — you'll be told when it can be claimed.`
              : `${indent.serialNo}: ${description}${cancelSuffix}${retrySuffix}${reorderSuffix}`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
        tx,
      );

      // Cancellation fan-out — when an indent is killed, the people who
      // signed off on it (tech / CEO) AND the requester's manager should
      // hear about it. They vouched for the purchase; if it falls apart
      // they need to know. Same for retry-payment (a failed payment is
      // also a "things have gone sideways" event worth flagging).
      if (toStatus === 'CANCELLED' || isRetryPayment) {
        const interested = new Set<string>();
        if (indent.techApprovedById)        interested.add(indent.techApprovedById);
        if (indent.ceoApprovedById)         interested.add(indent.ceoApprovedById);
        if (indent.managerApprovedById)     interested.add(indent.managerApprovedById);
        // Whoever was holding it when it was cancelled — Procurement while it
        // was being quoted, Finance (and the assigned associate) while it was
        // waiting on payment. They used to find out by the row vanishing.
        if (toStatus === 'CANCELLED') {
          const holderRoles: UserRole[] =
            ['AWAITING_PAYMENT', 'READY_FOR_PAYMENT'].includes(fromStatus) ? [UserRole.FINANCE, UserRole.PROCUREMENT]
            : ['APPROVED', 'QUOTATION_IN_PROGRESS', 'PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'].includes(fromStatus) ? [UserRole.PROCUREMENT]
            : [];
          if (holderRoles.length) {
            const holders = await tx.user.findMany({
              where: { role: { in: holderRoles }, isActive: true, deletedAt: null },
              select: { id: true },
            });
            for (const h of holders) interested.add(h.id);
          }
          if (indent.paymentAssigneeId) interested.add(indent.paymentAssigneeId);
          // Still waiting on approval: the department's admins had it in their queue.
          if (fromStatus === 'PENDING') {
            const admins = await tx.adminDepartment.findMany({
              where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: indent.departmentId },
              select: { userId: true },
            });
            for (const a of admins) interested.add(a.userId);
          }
        }
        // Notify every manager covering the requester (reports + department).
        for (const m of await managersCoveringUser(tx, indent.createdById)) interested.add(m);
        // Don't double-ping the actor, the creator (already notified
        // above), or responsible persons (handled in the RP loop).
        interested.delete(currentUser.id);
        interested.delete(indent.createdById);
        for (const rp of indent.responsiblePersons) interested.delete(rp.userId);

        const friendlyAction = isRetryPayment
          ? 'Payment retried — re-sent to Finance'
          : 'Cancelled';
        const titlePrefix = isRetryPayment ? 'Payment retry' : 'Indent cancelled';
        await this.notificationsService.createManyNotifications(
          [...interested].map((userId) => ({
            userId,
            type: 'WARNING' as const,
            title: `${titlePrefix} — ${indent.serialNo}`,
            message: `${friendlyAction}: ${indent.serialNo} (${fmtMoney(indent.grandTotal, indent.currency)}) for ${indent.createdBy.name}.${cancelSuffix}${retrySuffix}`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }

      // Sensitive/expensive indent by USER → notify their manager (sticky).
      // Convert to INR (fail-closed) before the threshold compare and use the
      // shared HIGH_VALUE_USER_INDENT_BUMP_THRESHOLD const — the old raw
      // `grandTotal >= 5000` compared a native-currency amount against a
      // hardcoded rupee figure, so a USD 4,999 (~₹4.1L) indent skipped the
      // manager ping while a USD 61 (~₹5k) one triggered it.
      if (
        toStatus === 'APPROVED' &&
        indent.createdBy.role === 'USER' &&
        toInrForApprovalGate(Number(indent.grandTotal), indent.currency) >= HIGH_VALUE_USER_INDENT_BUMP_THRESHOLD
      ) {
        // Notify every manager covering the requester (reports + department),
        // not just explicit links.
        const managerIds = await managersCoveringUser(tx, indent.createdById);
        await this.notificationsService.createManyNotifications(
          managerIds.map((managerId: string) => ({
            userId: managerId,
            type: 'WARNING' as const,
            title: `Heads up — high-value indent by ${indent.createdBy.name}`,
            message: `${indent.serialNo} (${fmtMoney(indent.grandTotal, indent.currency)}) for ${indent.createdBy.name} has been approved. Worth a look.`,
            relatedEntityId: id,
            relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }

      // A terminal indent (cancelled/rejected) means its procurement lines will
      // never arrive — re-check whether the BOM is now complete (its remaining
      // in-stock lines may all already be issued). NOT on RECEIVED: the actual
      // shelving (inventory-stock.receiveFromIndent) is what backfills
      // inventoryItemId, spawns the issue-requests, and runs the completion
      // check there — after the procured items are physically in stock.
      if (indent.bomListId && (toStatus === 'CANCELLED' || toStatus === 'REJECTED')) {
        await this.bomFulfillment.maybeCompleteBom(tx, indent.bomListId, currentUser.id);
      }

      return updated;
    });
  }

  /**
   * Update refund tracking on a cancelled paid indent. Both Procurement
   * (chasing the vendor) and Finance (verifying receipt) can call this —
   * whoever knows the latest state updates it. Race-safe via updateMany
   * with a refundStatus guard.
   *
   * Allowed transitions (mirrors approval-style state machine):
   *   PENDING   → RECEIVED | WRITE_OFF | DISPUTED
   *   DISPUTED  → RECEIVED | WRITE_OFF | PENDING (back-and-forth as vendor responds)
   *   WRITE_OFF → RECEIVED (rare miracle — vendor finally paid)
   *   RECEIVED  → terminal (no further changes; mistakes corrected via finance ops)
   */
  async updateRefund(
    currentUser: AuthenticatedUser,
    id: string,
    dto: { status: any; receivedDate?: string; receivedAmount?: number; transactionId?: string; notes?: string },
  ) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      include: { createdBy: { select: SAFE_USER_SELECT }, responsiblePersons: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    // Refund tracking is keyed off refundStatus, not the indent's lifecycle
    // status: a CANCELLED indent OR a re-ordered one (reorderWithRefund — back
    // in procurement while the original payment's refund is chased) both carry
    // a live refund. The refundStatus !== NONE check below is the real gate;
    // an indent with no tracked refund simply has nothing to update.
    if (indent.refundStatus === 'NONE') {
      throw new BadRequestException(
        'This indent has no refund tracked (cancelled before payment). Nothing to update.',
      );
    }

    const ALLOWED_REFUND: Record<string, string[]> = {
      PENDING:   ['RECEIVED', 'WRITE_OFF', 'DISPUTED'],
      DISPUTED:  ['RECEIVED', 'WRITE_OFF', 'PENDING'],
      WRITE_OFF: ['RECEIVED'],
      RECEIVED:  [], // terminal
      NONE:      [],
    };
    const fromRefund = indent.refundStatus;
    const toRefund = dto.status;
    if (!ALLOWED_REFUND[fromRefund]?.includes(toRefund)) {
      throw new BadRequestException(
        `Cannot move refund from ${fromRefund} to ${toRefund}.`,
      );
    }

    if (toRefund === 'RECEIVED') {
      if (dto.receivedAmount == null || dto.receivedAmount <= 0) {
        throw new BadRequestException('A positive received amount is required to mark RECEIVED.');
      }
      // Ceiling: never record a refund larger than the indent's value.
      if (Number(indent.grandTotal) > 0 && dto.receivedAmount > Number(indent.grandTotal)) {
        throw new BadRequestException(
          `Received refund (₹${Number(dto.receivedAmount).toLocaleString('en-IN')}) cannot exceed the indent total (₹${Number(indent.grandTotal).toLocaleString('en-IN')}).`,
        );
      }
    }
    if ((toRefund === 'WRITE_OFF' || toRefund === 'DISPUTED') && !dto.notes?.trim()) {
      throw new BadRequestException('Notes are required to ' + (toRefund === 'WRITE_OFF' ? 'write off' : 'dispute') + ' a refund.');
    }

    return this.prisma.$transaction(async (tx) => {
      const updateData: any = {
        refundStatus: toRefund,
        refundUpdatedById: currentUser.id,
        refundUpdatedAt: new Date(),
      };
      if (toRefund === 'RECEIVED') {
        updateData.refundReceivedDate = dto.receivedDate ? new Date(dto.receivedDate) : new Date();
        updateData.refundReceivedAmount = dto.receivedAmount;
        if (dto.transactionId) updateData.refundTransactionId = dto.transactionId;
      }
      if (dto.notes) updateData.refundNotes = dto.notes;

      // Race-safe claim — refuse if refundStatus drifted under us.
      const claim = await tx.indent.updateMany({
        where: { id, refundStatus: fromRefund },
        data: updateData,
      });
      if (claim.count === 0) {
        throw new BadRequestException(
          `Refund status for ${indent.serialNo} is no longer ${fromRefund} — refresh and try again.`,
        );
      }

      // Granular timeline event so the audit reads as a real narrative
      // ("Refund received ₹18,000 by Finance Manager on 4 Jun") instead
      // of generic "status changed".
      const actionMap: Record<string, string> = {
        RECEIVED:  'REFUND_RECEIVED',
        DISPUTED:  'REFUND_DISPUTED',
        WRITE_OFF: 'REFUND_WRITE_OFF',
        PENDING:   'REFUND_REOPENED',
      };
      const action = actionMap[toRefund] || 'REFUND_UPDATED';
      const noteBits: string[] = [];
      if (toRefund === 'RECEIVED') noteBits.push(`₹${Number(dto.receivedAmount).toLocaleString('en-IN')} received`);
      if (dto.transactionId) noteBits.push(`txn ${dto.transactionId}`);
      if (dto.notes) noteBits.push(dto.notes);
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, action, currentUser.id, noteBits.join(' · ') || undefined,
      );

      // Cross-notify — procurement updates → finance hears; finance
      // updates → procurement + creator hear. Keeps both teams in sync
      // without either having to poll.
      const isProcurement = currentUser.role === UserRole.PROCUREMENT;
      const recipientRoles = isProcurement
        ? [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE]
        : [UserRole.PROCUREMENT];
      const recipients = await tx.user.findMany({
        where: { role: { in: recipientRoles }, deletedAt: null },
        select: { id: true },
      });
      const friendly: Record<string, string> = {
        RECEIVED:  'Refund received',
        DISPUTED:  'Refund disputed',
        WRITE_OFF: 'Refund written off',
        PENDING:   'Refund re-opened',
      };
      // Plain phrasing for the body — keeps the raw enum ("moved to write_off")
      // and the shouty "by FINANCE" out of user-facing text.
      const refundState: Record<string, string> = {
        RECEIVED:  'has come through',
        DISPUTED:  'is being disputed by the vendor',
        WRITE_OFF: "has been written off — we won't be getting it back",
        PENDING:   'has been re-opened',
      };
      const refundPhrase = refundState[toRefund] || `is now ${String(toRefund).toLowerCase()}`;
      await this.notificationsService.createManyNotifications(
        recipients.map((r: { id: string }) => ({
          userId: r.id,
          type: toRefund === 'WRITE_OFF' || toRefund === 'DISPUTED' ? ('WARNING' as const) : ('INFO' as const),
          title: `${friendly[toRefund] || 'Refund updated'} — ${indent.serialNo}`,
          message: `The refund on ${indent.serialNo} ${refundPhrase} (updated by ${currentUser.name}).`,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );
      // Also notify the indent creator so they see the closure.
      if (indent.createdById !== currentUser.id) {
        await this.notificationsService.createNotification({
          userId: indent.createdById,
          type: 'INFO',
          title: `${friendly[toRefund] || 'Refund updated'} — ${indent.serialNo}`,
          message: `The refund on ${indent.serialNo} ${refundPhrase}.`,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        }, tx);
      }

      return tx.indent.findUnique({ where: { id } });
    });
  }

  /**
   * Set or revise the expected delivery date on a live indent. Procurement
   * uses this when:
   *   - They mark an indent ORDERED via the dedicated modal (status PATCH
   *     handles that path; the date comes through in the same body).
   *   - The vendor pushes the ETA around mid-flight and procurement needs
   *     to update the date without a status change (pure ETA update).
   *
   * Only allowed when status ∈ {APPROVED, ORDERED, IN_TRANSIT}. Earlier
   * statuses don't have an ETA yet; later statuses (RECEIVED/CANCELLED)
   * are terminal — the actualDeliveryDate field is what matters there.
   */
  async updateEta(
    currentUser: AuthenticatedUser,
    id: string,
    dto: { expectedDeliveryDate: string; expectedDeliveryHasTime?: boolean; notes?: string },
  ) {
    if (!dto.expectedDeliveryDate) {
      throw new BadRequestException('expectedDeliveryDate is required.');
    }
    const newDate = new Date(dto.expectedDeliveryDate);
    if (!Number.isFinite(newDate.getTime())) {
      throw new BadRequestException('expectedDeliveryDate is not a valid date.');
    }
    // Allow same-day — compared by IST day.
    if (isBeforeTodayIST(newDate)) {
      throw new BadRequestException('expectedDeliveryDate cannot be in the past.');
    }

    const indent = await this.prisma.indent.findUnique({
      where: { id },
      include: {
        createdBy: { select: SAFE_USER_SELECT },
        responsiblePersons: { include: { user: { select: SAFE_USER_SELECT } } },
      },
    });
    if (!indent) throw new NotFoundException('Indent not found');

    const ALLOWED_STATES = ['APPROVED', 'ORDERED', 'IN_TRANSIT'];
    if (!ALLOWED_STATES.includes(indent.status)) {
      throw new BadRequestException(
        `ETA can only be updated when the indent is ${ALLOWED_STATES.join(' / ')}. Current: ${indent.status}.`,
      );
    }

    const isFirstSet = indent.expectedDeliveryDate == null;
    const previousDate = indent.expectedDeliveryDate;

    return this.prisma.$transaction(async (tx) => {
      await tx.indent.update({
        where: { id },
        data: {
          expectedDeliveryDate: newDate,
          ...(dto.expectedDeliveryHasTime !== undefined
            ? { expectedDeliveryHasTime: dto.expectedDeliveryHasTime }
            : {}),
        },
      });

      // Granular timeline event so the audit reads cleanly:
      //   ETA_SET: "Expected by 10 Jun" (first time)
      //   ETA_UPDATED: "ETA moved from 10 Jun → 14 Jun" (revision)
      const fmt = (d: Date | null) =>
        d ? d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'unknown';
      const action = isFirstSet ? 'ETA_SET' : 'ETA_UPDATED';
      const noteParts: string[] = [];
      if (isFirstSet) {
        noteParts.push(`Expected by ${fmt(newDate)}`);
      } else {
        noteParts.push(`ETA changed: ${fmt(previousDate)} → ${fmt(newDate)}`);
      }
      if (dto.notes?.trim()) noteParts.push(dto.notes.trim());
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, action, currentUser.id, noteParts.join(' · '),
      );

      // Notify the requester + every responsible person so they see the
      // new ETA on their dashboard without polling. Skip the actor.
      const recipients = new Set<string>([indent.createdById, ...indent.responsiblePersons.map(rp => rp.userId)]);
      recipients.delete(currentUser.id);
      const title = isFirstSet
        ? `Delivery date set — ${indent.serialNo}`
        : `New delivery date — ${indent.serialNo}`;
      const etaNote = dto.notes?.trim() ? ` ${dto.notes.trim()}` : '';
      const message = isFirstSet
        ? `Your order ${indent.serialNo} is expected to arrive by ${fmt(newDate)}.${etaNote}`
        : `Delivery for ${indent.serialNo} is now expected by ${fmt(newDate)}.${etaNote}`;
      await this.notificationsService.createManyNotifications(
        [...recipients].map((userId) => ({
          userId,
          type: 'INFO' as const,
          title,
          message,
          relatedEntityId: id,
          relatedEntityType: 'INDENT',
        })),
        tx,
      );

      return tx.indent.findUnique({ where: { id } });
    });
  }

  // ---- Customs clearance (any indent in transit; currency-agnostic) ------

  /**
   * Guard: the customs flow applies to any indent that's IN_TRANSIT — currency-
   * agnostic (domestic INR shipments can carry duty/docs/delivery-order too).
   * (Paying an already-raised duty is allowed regardless of status — see
   * payCustomsDuty — because RECEIVED is reachable while duty is pending.)
   */
  private async assertCustomsApplicable(indent: { id: string; status: IndentStatus | string }) {
    const lines = await this.prisma.vendorAllocation.findMany({
      where: { indentId: indent.id },
      select: { shipmentStage: true },
    });
    if (!customsApplicable(String(indent.status), lines.map((l) => l.shipmentStage))) {
      throw new BadRequestException(
        `Customs clearance applies once goods are on the way — the indent in transit, or one of its lines in transit / at customs (current: ${String(indent.status).replace(/_/g, ' ').toLowerCase()}).`,
      );
    }
  }

  /**
   * Procurement records customs-clearance detail. NO status change — the indent
   * stays IN_TRANSIT; this is parallel tracking (same idea as refunds). Partial
   * update: the UI saves one sub-task at a time (Documentation notes, the
   * Delivery-Order CHA slip text, or the Duty shipment detail AWB/agent/bill).
   * Duty PAYMENTS live in CustomsDutyPayment (see addCustomsDuty).
   */
  async updateCustoms(
    currentUser: AuthenticatedUser,
    id: string,
    dto: {
      documentationNotes?: string;
      deliveryOrderChaNotes?: string;
      dutyAwb?: string;
      dutyShippingAgent?: string;
      dutyShippingBill?: string;
    },
  ) {
    const indent = await this.prisma.indent.findUnique({ where: { id }, select: { id: true, status: true } });
    if (!indent) throw new NotFoundException('Indent not found');
    await this.assertCustomsApplicable(indent);

    const trim = (v?: string) => (typeof v === 'string' ? v.trim() : v);
    const data: any = { customsUpdatedById: currentUser.id, customsUpdatedAt: new Date() };
    if (dto.documentationNotes !== undefined) data.customsDocumentationNotes = trim(dto.documentationNotes) || null;
    if (dto.deliveryOrderChaNotes !== undefined) data.customsDeliveryOrderChaNotes = trim(dto.deliveryOrderChaNotes) || null;
    if (dto.dutyAwb !== undefined) data.customsDutyAwb = trim(dto.dutyAwb) || null;
    if (dto.dutyShippingAgent !== undefined) data.customsDutyShippingAgent = trim(dto.dutyShippingAgent) || null;
    if (dto.dutyShippingBill !== undefined) data.customsDutyShippingBill = trim(dto.dutyShippingBill) || null;

    return this.prisma.$transaction(async (tx) => {
      await tx.indent.update({ where: { id }, data });
      // Audit only — no requester notification on detail edits. Procurement
      // saves these repeatedly while clearing; the requester sees the
      // "Customs clearance" status passively and is pinged on the meaningful
      // event (duty paid). Avoids notification spam at scale.
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'CUSTOMS_UPDATED', currentUser.id, 'Customs clearance detail updated.',
      );
      return tx.indent.findUnique({ where: { id }, include: { customsDutyPayments: true } });
    });
  }

  /**
   * Procurement raises a customs-duty payment for Finance to settle. Two
   * purchases per indent: INTERNAL (local/INR charges — CHA fees, handling)
   * and INTERNATIONAL (the foreign customs duty). Notifies Finance.
   */
  async addCustomsDuty(
    currentUser: AuthenticatedUser,
    id: string,
    dto: { kind: 'INTERNAL' | 'INTERNATIONAL'; amount: number; currency?: string; notes?: string },
  ) {
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: { id: true, serialNo: true, status: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    await this.assertCustomsApplicable(indent);

    if (dto.kind !== 'INTERNAL' && dto.kind !== 'INTERNATIONAL') {
      throw new BadRequestException('Duty kind must be INTERNAL or INTERNATIONAL.');
    }
    const amount = Number(dto.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new BadRequestException('A positive duty amount is required.');
    }
    const currency = (dto.currency || 'INR').trim().toUpperCase() || 'INR';
    // Validate against the allowed set — same gate every other money path uses.
    // A dirty code here would later convert at toInr's 1:1 fallback and could
    // mis-state the duty / slip a gate, so reject it at the door.
    if (!isAllowedCurrency(currency)) {
      throw new BadRequestException(`Unsupported currency "${dto.currency}". Allowed: ${ALLOWED_CURRENCIES.join(', ')}.`);
    }

    return this.prisma.$transaction(async (tx) => {
      const payment = await tx.customsDutyPayment.create({
        data: { indentId: id, kind: dto.kind, amount, currency, notes: dto.notes?.trim() || null, createdById: currentUser.id },
      });
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'CUSTOMS_DUTY_RAISED', currentUser.id,
        `${dto.kind} customs duty raised: ${currency} ${amount.toLocaleString('en-IN')}.`,
      );
      // Notify FINANCE only — ASSOCIATE_FINANCE is view-only on payments, so it
      // doesn't need the "duty to pay" pings.
      const financeUsers = await tx.user.findMany({
        where: { role: UserRole.FINANCE, isActive: true, deletedAt: null },
        select: { id: true },
      });
      await this.notificationsService.createManyNotifications(
        financeUsers.map((f: { id: string }) => ({
          userId: f.id, type: 'INFO' as const,
          title: `Customs duty to pay — ${indent.serialNo}`,
          message: `A ${fmtMoney(amount, currency)} ${dto.kind === 'INTERNAL' ? 'internal' : 'international'} customs duty was raised on ${indent.serialNo} — it's ready to pay.`,
          relatedEntityId: id, relatedEntityType: 'INDENT',
        })),
        tx,
      );
      return payment;
    });
  }

  /**
   * Procurement edits a PENDING customs-duty row (amount / currency / notes) —
   * e.g. a typo or a revised quote. Locked once Finance settles it (PAID);
   * the conditional claim makes that race-safe.
   */
  async updateCustomsDuty(
    currentUser: AuthenticatedUser,
    id: string,
    paymentId: string,
    dto: { amount?: number; currency?: string; notes?: string },
  ) {
    const payment = await this.prisma.customsDutyPayment.findUnique({ where: { id: paymentId } });
    if (!payment || payment.indentId !== id) throw new NotFoundException('Customs duty payment not found on this indent.');
    if (payment.status === 'PAID') throw new BadRequestException('This customs duty is already settled and can no longer be edited.');

    const data: any = {};
    if (dto.amount !== undefined) {
      const amount = Number(dto.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('A positive duty amount is required.');
      data.amount = amount;
    }
    if (dto.currency !== undefined) {
      const currency = String(dto.currency).trim().toUpperCase();
      if (!currency) throw new BadRequestException('Currency cannot be blank.');
      if (!isAllowedCurrency(currency)) {
        throw new BadRequestException(`Unsupported currency "${dto.currency}". Allowed: ${ALLOWED_CURRENCIES.join(', ')}.`);
      }
      data.currency = currency;
    }
    if (dto.notes !== undefined) data.notes = String(dto.notes).trim() || null;
    if (Object.keys(data).length === 0) throw new BadRequestException('Nothing to update.');

    return this.prisma.$transaction(async (tx) => {
      // Only edit while still PENDING — Finance might settle concurrently.
      const claim = await tx.customsDutyPayment.updateMany({
        where: { id: paymentId, status: 'PENDING' },
        data,
      });
      if (claim.count === 0) {
        throw new ConflictException('This customs duty was just settled — it can no longer be edited.');
      }
      const updated = await tx.customsDutyPayment.findUnique({ where: { id: paymentId } });
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'CUSTOMS_DUTY_EDITED', currentUser.id,
        `${payment.kind} customs duty updated → ${updated?.currency} ${Number(updated?.amount).toLocaleString('en-IN')}.`,
      );
      // Finance is about to settle this — ping them when the amount/currency
      // changes (material to what they pay). Skip pure notes-only edits.
      if (data.amount !== undefined || data.currency !== undefined) {
        const indent = await tx.indent.findUnique({ where: { id }, select: { serialNo: true } });
        const financeUsers = await tx.user.findMany({ where: { role: UserRole.FINANCE, isActive: true, deletedAt: null }, select: { id: true } });
        await this.notificationsService.createManyNotifications(
          financeUsers.map((f: { id: string }) => ({
            userId: f.id, type: 'INFO' as const,
            title: `Customs duty updated — ${indent?.serialNo}`,
            message: `The ${payment.kind === 'INTERNAL' ? 'internal' : 'international'} customs duty on ${indent?.serialNo} is now ${fmtMoney(updated?.amount, updated?.currency)}.`,
            relatedEntityId: id, relatedEntityType: 'INDENT',
          })),
          tx,
        );
      }
      return updated;
    });
  }

  /**
   * Finance marks a customs-duty row PAID. Reuses the mark-paid mechanics
   * (txn id + optional receipt), race-safe claim on status=PENDING. The parent
   * indent's status is NOT touched (stays IN_TRANSIT / wherever it is).
   */
  async payCustomsDuty(
    currentUser: AuthenticatedUser,
    id: string,
    paymentId: string,
    body: { transactionId?: string; notes?: string },
    receiptPath?: string,
  ) {
    if (!body.transactionId || !body.transactionId.trim()) {
      throw new BadRequestException('A transaction ID is required.');
    }
    const payment = await this.prisma.customsDutyPayment.findUnique({ where: { id: paymentId } });
    if (!payment || payment.indentId !== id) throw new NotFoundException('Customs duty payment not found on this indent.');
    if (payment.status === 'PAID') throw new BadRequestException('This customs duty is already paid.');

    const indent = await this.prisma.indent.findUnique({
      where: { id },
      include: { createdBy: { select: SAFE_USER_SELECT }, responsiblePersons: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    // Customs duty is money going out, so it's gated exactly like the other
    // payment paths: Associate Finance pays only what was assigned to it.
    this.assertMayPay(currentUser, indent);

    const result = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.customsDutyPayment.updateMany({
        where: { id: paymentId, status: 'PENDING' },
        data: {
          status: 'PAID',
          transactionId: body.transactionId!.trim(),
          receiptPath: receiptPath || undefined,
          paidById: currentUser.id,
          paidAt: new Date(),
          notes: body.notes?.trim() || payment.notes,
        },
      });
      if (claim.count === 0) {
        throw new ConflictException('This customs duty was just paid by someone else — refresh and try again.');
      }
      await this.approvalHistory.logAction(
        tx, 'INDENT', id, 'CUSTOMS_DUTY_PAID', currentUser.id,
        `${payment.kind} customs duty paid — txn ${body.transactionId}${receiptPath ? ' (receipt attached)' : ''}.`,
      );
      const procurement = await tx.user.findMany({ where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null }, select: { id: true } });
      const recipients = new Set<string>([indent.createdById, ...indent.responsiblePersons.map(rp => rp.userId), ...procurement.map(p => p.id)]);
      recipients.delete(currentUser.id);
      await this.notificationsService.createManyNotifications(
        [...recipients].map((userId) => ({
          userId, type: 'INFO' as const,
          title: `Customs duty paid — ${indent.serialNo}`,
          message: `The ${payment.kind === 'INTERNAL' ? 'internal' : 'international'} customs duty on ${indent.serialNo} has been paid.`,
          relatedEntityId: id, relatedEntityType: 'INDENT',
        })),
        tx,
      );
      return tx.customsDutyPayment.findUnique({ where: { id: paymentId } });
    });

    // Report back to Finance if an Associate Finance user paid this duty.
    // Outside the transaction: it's committed, and a notification must not
    // hold a write lock or be able to roll it back.
    await this.notifyFinanceOfAssociatePayment(
      currentUser,
      { id, serialNo: indent.serialNo, paymentAssignedById: indent.paymentAssignedById },
      { kind: 'Customs duty', transactionId: body.transactionId },
    );

    return result;
  }


  /**
   * Attach a photo to one indent line.
   *
   * Creator-only, matching the component-request rule: the person who asked
   * for the thing is the one who can show what they mean. Procurement reads
   * these while sourcing but does not supply them — a photo arriving from
   * someone other than the requester would be evidence of nothing.
   *
   * The line is looked up scoped to its indent, so an itemId belonging to a
   * different indent cannot be written through this route by pairing it with
   * an indent the caller happens to own.
   *
   * Returns the path being replaced, if any, so the caller can delete the
   * orphaned file.
   */
  async setItemAttachment(
    currentUser: AuthenticatedUser,
    indentId: string,
    itemId: string,
    file: { path: string; mime: string },
    expectName?: string,
  ): Promise<{ previousPath: string | null }> {
    const indent = await this.prisma.indent.findUnique({
      where: { id: indentId },
      select: { id: true, createdById: true },
    });
    if (!indent) throw new NotFoundException('Indent not found.');
    if (indent.createdById !== currentUser.id) {
      throw new ForbiddenException('You can only attach an image to an indent you raised.');
    }
    const line = await this.prisma.indentItem.findFirst({
      where: { id: itemId, indentId },
      select: { id: true, name: true, attachmentPath: true },
    });
    if (!line) throw new NotFoundException('That line is not on this indent.');

    // The raise form stages photos against rows by POSITION and only learns
    // the line ids from the create response. That response has no ORDER BY —
    // Prisma's nested create returns whatever Postgres yields, and every row
    // shares one `createdAt` because now() is transaction time, so there is no
    // tiebreak to sort on. It is insertion-ordered in practice and verified so,
    // but "in practice" is not a guarantee, and a photo silently landing on the
    // wrong line is worse than no photo: it is confidently wrong.
    //
    // So the caller states which line it believes it is attaching to, and a
    // disagreement is refused rather than written.
    if (expectName !== undefined && expectName.trim() !== (line.name ?? '').trim()) {
      throw new BadRequestException(
        `That photo was meant for "${expectName}" but this line is "${line.name}". Nothing was attached — reopen the indent and add it from there.`,
      );
    }

    await this.prisma.indentItem.update({
      where: { id: itemId },
      data: { attachmentPath: file.path, attachmentMime: file.mime },
    });
    return { previousPath: line.attachmentPath ?? null };
  }

}

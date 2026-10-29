import { Injectable, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { ASSIGNABLE_USER } from '../common/utils/assignable-user.util';
import { PrismaClient, BomListStatus, BomLineReviewStatus, UserRole, ComponentCategory, RequestStatus, IndentStatus, Prisma, NotificationType } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { generateSerial } from '../common/utils/serial-generator.util';
import { NotificationsService } from '../notifications/notifications.service';
import { RequestsService } from '../requests/requests.service';
import { IndentsService } from '../indents/indents.service';
import { ApprovalHistoryService } from '../approval-history/approval-history.service';
import { summarizeBomProgress } from './bom-fulfillment.service';
import { NON_ASSIGNABLE_RESPONSIBLE_ROLES } from '../common/utils/assignable-roles.util';
import { ALLOWED_CURRENCIES, toInr } from '../common/config/thresholds';
import { managerCoversUser, managerScopeUserWhere, managersCoveringUser } from '../common/utils/manager-scope.util';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { expandWithAncestors, loadDepartmentTree } from '../common/utils/department-tree.util';
import {
  LIVE_REQUEST_STATUSES,
  canReraiseOnBom,
  partitionForTeardown,
  teardownRequestWhere,
  teardownRequestData,
  isItemVisibleToDepartment,
  historyPage,
  batchDepartmentScope,
} from './bom-workflow.util';
import {
  CreateBomListDto,
  UpdateBomListDto,
  AddBomListItemsDto,
  UpdateBomListItemDto,
  CreateBomListCustomItemDto,
  UpdateBomListCustomItemDto,
  ReviewBomLinesDto,
  ReviewerEditsDto,
} from './dto';

// ─── Edit-after-route (revise) window ───────────────────────────────────────
// A ROUTED BOM stays editable by its creator until procurement's quote is
// "done". There is NO Quotation.APPROVED writer in the procurement flow — the
// firm-price re-approval pushes the *indent* to READY_FOR_PAYMENT instead
// (indent-approval.service.ts), so the indent's own status is the single
// source of truth for "quote done". The window is open only while the spawned
// indent is still in the quoting phase.
const REVISABLE_INDENT_STATUSES = new Set<IndentStatus>([
  IndentStatus.PENDING,
  IndentStatus.APPROVED,
  IndentStatus.QUOTATION_IN_PROGRESS,
]);
// The in-stock lane closes the window the instant inventory physically issues
// a spawned request (anything past APPROVED / YET_TO_ISSUE). Auto-reversing
// already-issued stock is unsafe and out of scope, so we LOCK revise rather
// than try to claw it back. REJECTED requests (from a prior revise) don't block.
const REVISABLE_REQUEST_STATUSES = new Set<RequestStatus>([
  RequestStatus.PENDING,
  RequestStatus.APPROVED,
  RequestStatus.YET_TO_ISSUE,
  RequestStatus.REJECTED,
]);

// A ROUTED BOM's "one indent" is really "one LIVE indent". Revising, bouncing,
// or revoking a routed BOM CANCELS its current indent, and re-routing spawns a
// fresh one — so a re-routed BOM accumulates spawnedIndents ordered createdAt
// asc as [old CANCELLED, …, current]. The teardown + act-on-indent paths must
// target the single non-terminal (live) indent, never spawnedIndents[0] (the
// OLDEST — usually already dead). Returns null when every indent is terminal
// (nothing live to act on). At most one non-terminal indent exists at a time:
// re-route always cancels the prior before creating the next.
const TERMINAL_INDENT_STATUSES = new Set<IndentStatus>([
  IndentStatus.CANCELLED,
  IndentStatus.REJECTED,
  IndentStatus.RECEIVED,
]);
function liveSpawnedIndent<T extends { status: IndentStatus }>(indents: T[] | null | undefined): T | null {
  return (indents ?? []).find((i) => !TERMINAL_INDENT_STATUSES.has(i.status)) ?? null;
}

// An indent only reaches Procurement's queue once it clears approval and flips
// PENDING → QUOTATION_IN_PROGRESS — that hand-off is exactly when the "New
// indent to quote" ping fires (see IndentApprovalService). So PENDING is the
// ONLY live status Procurement has never been told about. The BOM teardown
// paths (revise / bounce / revoke) cancel the live indent and notify
// Procurement it's gone — but if it was still PENDING, Procurement never saw it
// in the first place, so that "cancelled" ping is contextless noise. Gate the
// Procurement notification on this so they only hear about indents they had.
function procurementHasSeenIndent(status: IndentStatus): boolean {
  return status !== IndentStatus.PENDING;
}

// When a BOM revision (or an indent-line send-back) supersedes a routed
// version, that version's live indent is CANCELLED and its un-issued requests
// REJECTED, each stamped with this note in its cancellation / rejection reason.
// It's the durable signal that an artifact belongs to a CLOSED earlier version
// — whose full line set is preserved in that version's snapshot — rather than
// the BOM's live version.
//
// The writers (revise / send-back-for-revision) and the readers (findOne's
// rollup filter + isRevisable) share this ONE builder + matcher so the phrasing
// can never drift apart: edit the note here and both sides move together. This
// is what keeps a BOM revised N times from dragging (lines × revisions) dead
// rows into its slip — findOne surfaces only the live version and reports the
// rest as a count, and the snapshot dropdown is where an earlier version's
// lines are actually inspected.
const supersededByRevisionNote = (toVersion: number) => `superseded by v${toVersion}`;
const SUPERSEDED_BY_REVISION_RE = /superseded by v\d+/i;
const isSupersededByRevision = (
  r: { cancellationReason?: string | null; rejectionReason?: string | null } | null | undefined,
): boolean => SUPERSEDED_BY_REVISION_RE.test(r?.cancellationReason ?? r?.rejectionReason ?? '');

/**
 * BOM Lists — Bill-of-Materials batch component requests.
 *
 * Lifecycle (deferred-split architecture, "Option B"):
 *
 *   DRAFT
 *     ↓ submit()                              creator
 *   SUBMITTED
 *     ↓ approve()                             creator's manager / dept admin / super-admin
 *   MANAGER_APPROVED  (transient — routeBom fires in the same tx)
 *     ↓ routeBom() — internal, triggered the instant approval clears
 *   ROUTED   (spawns ComponentRequests + at most one Indent)
 *
 * BOM approval is a SINGLE stage. One manager OR admin sign-off clears the
 * whole BOM; there is no separate tech/CEO stage at the BOM level. The BOM
 * never rests at MANAGER_APPROVED — approve() claims SUBMITTED→MANAGER_APPROVED
 * and routes in the same transaction, so MANAGER_APPROVED is only ever a
 * momentary in-tx waypoint kept for the proven race-guard + audit stamp.
 *
 * Self-exemption: a MANAGER or ADMIN submitting their OWN BOM needs no
 * separate approver (you don't approve your own request), REGARDLESS of
 * whether it carries a procurement path. submit() takes a fast-path that
 * approves + routes in one shot. Regular USER / LAB submitters still need a
 * manager/admin sign-off; SUPER_ADMIN / FINANCE can't raise BOMs at all.
 *
 * After ROUTED the spawned ComponentRequests + Indent run on their own
 * lifecycles — the BOM itself doesn't transition further. (There was
 * once a RECEIVED terminal state, but no writer ever populated it; the
 * audit trail lives on the spawned artefacts instead.)
 *
 *   A SUBMITTED BOM can reject() → REJECTED (terminal; creator may recall a
 *   SUBMITTED BOM to fix + resubmit fresh, but a REJECTED BOM stays as audit
 *   and the creator opens a new one if needed).
 *
 * Why deferred routing:
 *   - Pre-split, the BOM is ONE thing reviewers see in one place. No
 *     juggling N component requests + an indent across two queues.
 *   - At-scale (200-300+ items per BOM) the audit log stays compact:
 *     ~4 BomListAuditEntry rows per lifecycle vs. N×3 ApprovalHistory
 *     rows under the old per-request flow.
 *
 * routeBom() is the only place where the BOM "splits" into downstream
 * artefacts: in-stock inventory lines → one ComponentRequest each,
 * out-of-stock + custom lines → one bundled Indent. Both carry bomListId
 * so the I/P Requests and Indents pages render "from BOM-XXX" chips.
 * In-stock ComponentRequests land at APPROVED (the BOM approval already
 * cleared them; in-stock pulls commit no spend). The spawned Indent is the
 * boundary: it is created as a NORMAL indent (PENDING, tech + CEO PENDING)
 * and runs the standard procurement cycle on its own — quotes, dept-admin
 * tech approval, CEO above threshold, finance/payment. The BOM approval is
 * "yes, raise this"; the indent's own gates are the spend controls.
 */
@Injectable()
export class BomListsService {
  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
    private requestsService: RequestsService,
    private indentsService: IndentsService,
    private approvalHistory: ApprovalHistoryService,
  ) {}

  /**
   * List the caller's BOM lists (newest first). Lists are private to creator
   * — there's no sharing in v1.
   */
  /**
   * The caller's own BOMs that are still awaiting a decision and already carry
   * this inventory item.
   *
   * Why it exists: the request form refuses to stack a second request on an
   * item the user already has open, but it could only see ComponentRequest
   * rows — and a BOM does not become ComponentRequests until it is ROUTED,
   * which is after approval. So for the whole window where a BOM sits waiting,
   * its lines were invisible, and the same person could ask for the same part
   * twice without a word. That window is exactly where the double-ask is most
   * likely, because the BOM has not produced anything visible yet.
   *
   * DRAFT is included: it is the user's own unsent list, and being told "it is
   * already on BOM-004" is more useful than silently raising a second ask they
   * will have to reconcile later.
   *
   * Creator-scoped like findAll — this answers "have I already asked for
   * this", not "has anyone".
   */
  async openListsContainingItem(currentUser: AuthenticatedUser, inventoryItemId: string) {
    const lists = await this.prisma.bomList.findMany({
      where: {
        createdById: currentUser.id,
        deletedAt: null,
        status: { in: [BomListStatus.DRAFT, BomListStatus.SUBMITTED, BomListStatus.MANAGER_APPROVED] },
        items: { some: { inventoryItemId } },
      },
      select: {
        id: true, serialNo: true, name: true, status: true,
        // `unit` lives on the inventory item, not the BOM line.
        items: {
          where: { inventoryItemId },
          select: { qty: true, inventoryItem: { select: { unit: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return lists.map((l) => ({
      id: l.id,
      serialNo: l.serialNo,
      name: l.name,
      status: l.status,
      qty: l.items.reduce((sum, i) => sum + Number(i.qty ?? 0), 0),
      unit: l.items[0]?.inventoryItem?.unit ?? '',
    }));
  }

  async findAll(currentUser: AuthenticatedUser, filters: { status?: BomListStatus; search?: string; take?: number; skip?: number }) {
    const where: any = { createdById: currentUser.id };
    // Explicit status filter wins. With none, the active BOM Lists table hides
    // the two terminals — COMPLETED (fully issued → moved to History) and
    // REJECTED (dead) — so the default view shows only live work. History pages
    // pass the explicit terminal filter to surface them.
    if (filters.status) {
      where.status = filters.status;
    } else {
      where.status = { notIn: [BomListStatus.COMPLETED, BomListStatus.REJECTED] };
    }
    // Case-insensitive search across BOM serial number + name (the two
    // human-identifiable columns). Additive — callers that omit it are
    // unaffected.
    const s = filters.search?.trim();
    if (s) {
      where.OR = [
        { serialNo: { contains: s, mode: 'insensitive' } },
        { name: { contains: s, mode: 'insensitive' } },
      ];
    }

    const take = Math.min(filters.take || 100, 200);
    const skip = filters.skip || 0;

    const [items, total] = await Promise.all([
      this.prisma.bomList.findMany({
        where,
        // `select` (not `include`): the BOM Lists table reads only the
        // scalars below + project name + line counts + the spawned
        // request/indent status rollups. Everything else the `include` used
        // to ship (department + responsiblePersons relations, the ~20
        // approval-FK / timestamp / total scalars, `rejectionReason`,
        // `updatedAt`, `deletedAt`) is read ONLY by the editor modal, which
        // fetches its own `findOne` detail — so none of it belongs on the list.
        select: {
          id: true,
          serialNo: true,
          name: true,
          status: true,
          // Revision counter (vN badge) + inherited-approval flag. The latter
          // lets the row's Submit confirm say "re-submitting routes immediately"
          // instead of the misleading "manager will review" on a revised DRAFT.
          version: true,
          approvalInherited: true,
          createdAt: true,
          project: { select: { id: true, name: true } },
          // The table uses (items + customItems) as the total-line count for
          // empty-list detection. The spawned-* counts were never read (the
          // rows themselves are fetched below), so they're dropped.
          _count: { select: { items: true, customItems: true } },
          // Lightweight spawned-indent header so the row can render the
          // "IND-002 · PENDING" procurement chips + the tech-approval rollup
          // inline. `ceoApprovalStatus` dropped — only the editor modal reads
          // it. Soft-deleted indents filtered out (they survive deleteMany).
          spawnedIndents: {
            where: { deletedAt: null },
            select: {
              id: true, serialNo: true, status: true,
              techApprovalStatus: true,
              // Needed by isRevisable() to skip prior-revision debris: a
              // re-routed BOM still carries earlier versions' CANCELLED indents,
              // which must not gate the live version's revisability.
              cancellationReason: true,
              // Line-level fields feed summarizeBomProgress()'s "pending" count
              // (procurement lines not yet issued to the requester). Stripped
              // from the response payload after the count is computed — the row
              // ships two integers, never the per-line array, so it stays lean
              // even for a 700-line BOM.
              items: {
                select: { id: true, reviewStatus: true, assignedToUserQty: true, qty: true },
              },
            },
          },
          // Per-request status snapshot — summarizeBomProgress() reads `.status`
          // (received vs pending) and `sourceIndentItemId` (so a procured line
          // already turned into its issue-request isn't double-counted against
          // the indent). rejectionReason rides along for the same isRevisable()
          // superseded skip as the indents above.
          spawnedRequests: {
            where: { deletedAt: null },
            select: { status: true, rejectionReason: true, sourceIndentItemId: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.bomList.count({ where }),
    ]);

    // Attach per-row derivations, then trim the payload:
    //   • revisable  — edit-after-route flag driving the row's "Revise" button.
    //   • progress   — { issued, pending } component counts for the row's
    //                  one-line status summary (single source of truth with
    //                  maybeCompleteBom, so "0 pending" ⇔ COMPLETED). "issued"
    //                  = handed to the requester (inventory→user), not
    //                  goods-received-from-vendor.
    // The indent `items` were selected only to compute `progress`; strip them
    // so the list response never carries per-line arrays (scale-proof at 700+
    // lines). `revisable` reads only status + reasons, so order is irrelevant.
    const withRevisable = items.map((it) => {
      const progress = summarizeBomProgress(it.spawnedRequests, it.spawnedIndents);
      const spawnedIndents = it.spawnedIndents.map(({ items: _items, ...rest }) => rest);
      return { ...it, spawnedIndents, progress, revisable: this.isRevisable(it) };
    });

    return { items: withRevisable, total };
  }

  /**
   * Detail view — full items + spawned-requests breakdown for the audit
   * page on a SUBMITTED list.
   */
  async findOne(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        // Needed by the approval slip modal header ("Submitted by …"); without
        // it the join omits the creator and the UI falls back to "Unknown".
        createdBy: { select: { id: true, name: true } },
        // Power the slip's "Approved by …" / "Rejected by …" banners — without
        // these relations the scalar FKs come back but the names render blank.
        managerApprovedBy: { select: { id: true, name: true } },
        rejectedBy: { select: { id: true, name: true } },
        responsiblePersons: { select: { userId: true, user: { select: { id: true, name: true } } } },
        items: {
          include: {
            inventoryItem: {
              select: { id: true, name: true, unit: true, stock: true, category: true, departmentId: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        customItems: {
          orderBy: { createdAt: 'asc' },
        },
        // Per-line status rollup — populated for SUBMITTED lists so the
        // requester can see at a glance where every spawned item stands
        // without navigating to /user/ip-requests separately. Includes
        // approval signals so the UI can show "awaiting manager / tech /
        // CEO" inline.
        spawnedRequests: {
          // Filter soft-deleted out — recall sets deletedAt on these,
          // but the join would otherwise still surface them.
          where: { deletedAt: null },
          select: {
            id: true,
            serialNo: true,
            qtyRequested: true,
            qtyIssued: true,
            // `status` covers the full lifecycle including approval —
            // PENDING (awaiting manager) → APPROVED → YET_TO_ISSUE →
            // IN_USE → RETURNED/CONSUMED/EMBEDDED/DISPOSED, plus
            // REJECTED + OVERDUE.
            status: true,
            // inventoryItemId maps each spawned request back to its BOM in-stock
            // line (BomListItem is unique per inventory item within a BOM), so the
            // slip can show the line's LIVE fulfilment status (awaiting issue vs
            // issued) instead of only its approval verdict. sourceIndentItemId
            // separates route-time in-stock requests (null) from the post-receipt
            // issue-requests spawned when a PROCURED line lands (non-null) — only
            // the former belong to an in-stock line.
            inventoryItemId: true,
            sourceIndentItemId: true,
            inventoryItem: { select: { name: true, unit: true } },
            createdAt: true,
            // Distinguishes a request REJECTED because a BOM revision superseded
            // it (hidden from this live slip) from one a manager genuinely
            // declined (kept). See isSupersededByRevision.
            rejectionReason: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        spawnedIndents: {
          where: { deletedAt: null },
          select: {
            id: true,
            serialNo: true,
            status: true,
            techApprovalStatus: true,
            ceoApprovalStatus: true,
            grandTotal: true,
            currency: true,
            createdAt: true,
            // Distinguishes an indent CANCELLED because a BOM revision
            // superseded it (hidden from this live slip — its lines live in the
            // version snapshot) from one procurement genuinely cancelled on the
            // current version (kept). See isSupersededByRevision.
            cancellationReason: true,
            // ETA so the rollup detail row can show "in transit — <date>" the
            // same way the Indents page does (expectedDeliveryHasTime decides
            // whether to render a time component).
            expectedDeliveryDate: true,
            expectedDeliveryHasTime: true,
            // Customs fields — let the BOM rollup surface the same "Customs
            // clearance" pseudo-status the Indents page derives for an
            // in-transit indent that has any customs activity recorded.
            customsDocumentationNotes: true,
            customsDeliveryOrderChaNotes: true,
            customsDutyAwb: true,
            customsDutyShippingAgent: true,
            customsDutyShippingBill: true,
            customsDutyPayments: { select: { id: true } },
            // Full per-line shape so the slip can render the indent line by
            // line (price, purpose, part no., source link) AND drive the
            // per-line review UI off reviewStatus / reviewNote — the indent
            // analogue of the BOM's own per-line review one layer up.
            items: {
              select: {
                id: true, name: true, qty: true, unit: true,
                unitAmount: true, total: true, currency: true, purpose: true,
                partNumber: true, category: true, url: true,
                reviewStatus: true, reviewNote: true,
              },
            },
            // Per-line receipt signals. shipmentStage + actualDeliveryDate are
            // stamped per vendor allocation as shipments land, so we can derive
            // each indent line's arrival state (in transit / partly / received)
            // instead of only showing the indent-level status. indentItemId
            // ties each allocation back to its line.
            vendorAllocations: {
              select: { indentItemId: true, shipmentStage: true, actualDeliveryDate: true },
            },
            // Allocation count lets the slip tell a freshly-spawned indent
            // (no procurement activity → safe to tech/CEO-approve inline) from
            // one that's bounced back for firm-price re-approval (has vendor
            // allocations → must be reviewed against the quote in the Indents
            // view, not blind-approved here).
            _count: { select: { vendorAllocations: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanView(currentUser, list);
    // Attach a derived per-line receiptStatus to each spawned indent line so
    // the BOM view can show arrival progress line-by-line (a multi-vendor
    // indent can be part-delivered — the indent-level status alone hides which
    // lines have landed). Derived from the line's own vendor allocations,
    // falling back to the indent status for legacy/no-allocation lines.
    const spawnedIndentsAll = (list.spawnedIndents || []).map((ind: any) => ({
      ...ind,
      items: (ind.items || []).map((it: any) => ({
        ...it,
        receiptStatus: this.deriveLineReceiptStatus(
          ind.status,
          (ind.vendorAllocations || []).filter((a: any) => a.indentItemId === it.id),
        ),
      })),
    }));
    // Drop prior-revision debris before the slip ever sees it. A BOM revised N
    // times accumulates the CANCELLED indent + REJECTED requests of every closed
    // version; rendering them here would bury the live version under (lines ×
    // revisions) dead rows — the exact "100 components × 7 revisions = 700 dead
    // lines eat the whole slip" bloat we must never carry. Each superseded
    // artifact's full context is preserved in that version's snapshot (the
    // dropdown replays it), so the live slip surfaces ONLY the current version
    // and reports the rest as a count. `isSupersededByRevision` reads the
    // cancellation / rejection reason the revise / send-back paths stamp — the
    // single shared marker, so this can't drift from the writers.
    const spawnedIndents = spawnedIndentsAll.filter((i: any) => !isSupersededByRevision(i));
    const allRequests = list.spawnedRequests || [];
    const spawnedRequests = allRequests.filter((r: any) => !isSupersededByRevision(r));
    const supersededCounts = {
      indents: spawnedIndentsAll.length - spawnedIndents.length,
      requests: allRequests.length - spawnedRequests.length,
    };
    // A BOM accumulates more than one spawned indent over its life: revising a
    // ROUTED BOM cancels its current indent and re-routing spawns a fresh one,
    // so the retained set is [ (superseded ones filtered out) …, live ]
    // (createdAt asc). The BOM's *current* indent is the LIVE (non-terminal)
    // one — at most one exists at a time. This is the single thing the approval
    // slip acts on, so compute it once here (backend-owned) instead of having
    // every caller re-derive it and risk drift. If every retained indent is
    // terminal (e.g. the current version's indent was received) fall back to the
    // most recent, for the read-only "indent X is received/cancelled" copy.
    const activeIndent =
      liveSpawnedIndent(spawnedIndents) ?? spawnedIndents[spawnedIndents.length - 1] ?? null;
    // `revisable` drives the editor's edit-after-route affordance. Computed
    // from the status rollups already included above — no extra query.
    // `supersededCounts` lets the modal show a quiet "N earlier-revision line(s)
    // kept in history" note in place of the dead rows.
    return {
      ...list,
      spawnedRequests,
      spawnedIndents,
      activeIndent,
      supersededCounts,
      revisable: this.isRevisable(list),
    };
  }

  /**
   * Derive a single BOM indent line's arrival state from its vendor
   * allocations (+ the indent status as a fallback). Used only for display in
   * the BOM detail view.
   *   RECEIVED            — every allocation on the line has landed
   *   PARTIALLY_RECEIVED  — some allocations landed, others still in transit
   *   IN_TRANSIT          — order is placed/shipping but nothing on this line in yet
   *   NOT_STARTED         — still in approval / quotation / payment, not ordered
   */
  private deriveLineReceiptStatus(
    indentStatus: string,
    allocs: Array<{ actualDeliveryDate: Date | null }>,
  ): 'NOT_STARTED' | 'IN_TRANSIT' | 'PARTIALLY_RECEIVED' | 'RECEIVED' {
    const shipping = ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'];
    if (allocs.length > 0) {
      const delivered = allocs.filter((a) => a.actualDeliveryDate != null).length;
      if (delivered === allocs.length) return 'RECEIVED';
      if (delivered > 0) return 'PARTIALLY_RECEIVED';
      return shipping.includes(indentStatus) ? 'IN_TRANSIT' : 'NOT_STARTED';
    }
    // No per-vendor allocations on this line — derive from the indent status.
    if (indentStatus === 'RECEIVED') return 'RECEIVED';
    if (indentStatus === 'PARTIALLY_RECEIVED') return 'PARTIALLY_RECEIVED';
    if (['ORDERED', 'IN_TRANSIT'].includes(indentStatus)) return 'IN_TRANSIT';
    return 'NOT_STARTED';
  }

  /**
   * Create a new draft list. Generates BOM-XXX serial, captures list-level
   * settings, attaches responsible persons.
   */
  async create(currentUser: AuthenticatedUser, dto: CreateBomListDto) {
    // Department scope check. Without this, USER1 (Electronic) could
    // POST /bom-lists with departmentId pointing at Software — confirmed
    // live: cross-dept BOM accepted with 201. The Indent create flow has
    // the same guard; this is the BOM equivalent. Mirrors the rules in
    // `IndentsService.createInTx`:
    //   - SUPER_ADMIN / PROCUREMENT / FINANCE / INVENTORY / LAB: org-wide
    //   - ADMIN: only departments they administer
    //   - USER / MANAGER / LAB-internal: only their own department
    {
      const role = currentUser.role;
      if (role === UserRole.USER || role === UserRole.MANAGER || role === UserRole.LAB) {
        if (currentUser.departmentId !== dto.departmentId) {
          throw new ForbiddenException('You can only create BOM lists under your own department.');
        }
      } else if (role === UserRole.ADMIN) {
        const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
        if (!adminDeptIds.includes(dto.departmentId)) {
          throw new ForbiddenException('You can only create BOM lists under departments you administer.');
        }
      }
    }

    // Block LAB / global operational roles (and SUPER_ADMIN) from being ADDED
    // as accountable parties; the creator is exempt (force-added as a
    // responsible person below regardless of their own role).
    // Fail loud on unresolved UUIDs — see matching note in IndentsService.
    const respIds = dto.responsiblePersonIds.length > 0
      ? (await this.prisma.user.findMany({
          where: {
            id: { in: dto.responsiblePersonIds },
            ...ASSIGNABLE_USER,
            OR: [
              { role: { notIn: NON_ASSIGNABLE_RESPONSIBLE_ROLES } },
              { id: currentUser.id },
            ],
          },
          select: { id: true },
        })).map(u => u.id)
      : [];
    if (respIds.length !== dto.responsiblePersonIds.length) {
      const missing = dto.responsiblePersonIds.filter((id) => !respIds.includes(id));
      throw new BadRequestException(
        `One or more selected responsible persons no longer exist or aren't assignable: ${missing.join(', ')}. Refresh and pick again.`,
      );
    }
    // Always include the creator as a responsible person if not already there —
    // mirrors how RequestForm pre-selects "Me".
    if (!respIds.includes(currentUser.id) && currentUser.role !== UserRole.SUPER_ADMIN) {
      respIds.push(currentUser.id);
    }

    return this.prisma.$transaction(async (tx) => {
      const serialNo = await generateSerial(tx, 'bomList', 'BOM');
      const list = await tx.bomList.create({
        data: {
          serialNo,
          name: dto.name.trim(),
          projectId: dto.projectId ?? null,
          departmentId: dto.departmentId,
          // Pass nature only if provided — the schema default (TEMPORARY)
          // kicks in otherwise. List-level nature is vestigial; per-row
          // BomListItem.nature is the source of truth.
          ...(dto.nature !== undefined ? { nature: dto.nature } : {}),
          durationValue: dto.durationValue,
          durationUnit: dto.durationUnit,
          purpose: dto.purpose?.trim() || null,
          createdById: currentUser.id,
          status: BomListStatus.DRAFT,
          responsiblePersons: { create: respIds.map(id => ({ userId: id })) },
        },
        include: {
          project: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          responsiblePersons: { select: { userId: true, user: { select: { id: true, name: true } } } },
          _count: { select: { items: true, customItems: true, spawnedRequests: { where: { deletedAt: null } }, spawnedIndents: { where: { deletedAt: null } } } },
        },
      });
      // Seed the timeline so the Timeline drawer always has at least one
      // entry to render even before any items get added.
      await this.writeAudit(tx, list.id, 'CREATED', currentUser.id, undefined, {
        name: list.name,
        departmentId: list.departmentId,
        projectId: list.projectId,
      });
      return list;
    });
  }

  /**
   * Rename / change list-level settings. DRAFT-only — once SUBMITTED the
   * list is a frozen audit record.
   */
  async update(currentUser: AuthenticatedUser, id: string, dto: UpdateBomListDto) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'edit');

    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.projectId !== undefined) data.projectId = dto.projectId;
    if (dto.nature !== undefined) data.nature = dto.nature;
    if (dto.durationValue !== undefined) data.durationValue = dto.durationValue;
    if (dto.durationUnit !== undefined) data.durationUnit = dto.durationUnit;
    // Shared procurement purpose — empty string clears it back to null so a
    // blank line falls through to the generated default at routeBom.
    if (dto.purpose !== undefined) data.purpose = dto.purpose?.trim() || null;

    return this.prisma.$transaction(async (tx) => {
      // Responsible-person swap: delete-then-recreate so the join table
      // ends up with exactly the requested set. Same pattern the existing
      // vendor-allocation save uses.
      if (dto.responsiblePersonIds !== undefined) {
        const filtered = dto.responsiblePersonIds.length > 0
          ? (await tx.user.findMany({
              // Block LAB / global operational roles (and SUPER_ADMIN); the
              // list's owner stays allowed even if their role is blocked.
              where: {
                id: { in: dto.responsiblePersonIds },
            ...ASSIGNABLE_USER,
                OR: [
                  { role: { notIn: NON_ASSIGNABLE_RESPONSIBLE_ROLES } },
                  { id: list.createdById },
                ],
              },
              select: { id: true },
            })).map((u: any) => u.id)
          : [];
        await tx.bomListResponsiblePerson.deleteMany({ where: { bomListId: id } });
        if (filtered.length > 0) {
          await tx.bomListResponsiblePerson.createMany({
            data: filtered.map((uid: string) => ({ bomListId: id, userId: uid })),
          });
        }
      }
      return tx.bomList.update({
        where: { id },
        data,
        include: {
          project: { select: { id: true, name: true } },
          department: { select: { id: true, name: true } },
          responsiblePersons: { select: { userId: true, user: { select: { id: true, name: true } } } },
          _count: { select: { items: true, customItems: true, spawnedRequests: { where: { deletedAt: null } }, spawnedIndents: { where: { deletedAt: null } } } },
        },
      });
    });
  }

  /**
   * Soft-delete a DRAFT list. SUBMITTED lists are audit records — don't
   * delete (the spawned ComponentRequests would lose their back-ref).
   */
  async remove(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'delete');
    await this.prisma.bomList.delete({ where: { id } });
    return { ok: true };
  }

  /**
   * Bulk add items to a list. Idempotent: adding an item that's already in
   * the list updates qty in place (driven by the @@unique constraint).
   */
  async addItems(currentUser: AuthenticatedUser, id: string, dto: AddBomListItemsDto) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: { department: { select: { id: true } } },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'add items to');

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('No items supplied.');
    }

    // Validate every inventory item exists + is alive (soft-delete-aware).
    // Done up front so we can fail the whole batch with a clear error
    // instead of partially adding.
    const ids = Array.from(new Set(dto.items.map(i => i.inventoryItemId)));
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, departmentId: true, isShared: true },
    });
    if (items.length !== ids.length) {
      throw new BadRequestException('One or more inventory items not found.');
    }
    await this.assertItemsVisibleToDepartment(list.departmentId, items);

    // Track which inventoryItemIds were already in the list so we can return
    // accurate { added, incremented } counts to the frontend.
    const existing = await this.prisma.bomListItem.findMany({
      where: { bomListId: id, inventoryItemId: { in: ids } },
      select: { inventoryItemId: true },
    });
    const alreadyIn = new Set(existing.map(e => e.inventoryItemId));
    const incremented = dto.items.filter(i => alreadyIn.has(i.inventoryItemId)).length;
    const added = dto.items.length - incremented;

    await this.prisma.$transaction(async (tx) => {
      for (const line of dto.items) {
        await tx.bomListItem.upsert({
          where: { bomListId_inventoryItemId: { bomListId: id, inventoryItemId: line.inventoryItemId } },
          create: {
            bomListId: id,
            inventoryItemId: line.inventoryItemId,
            qty: line.qty,
            ...(line.nature !== undefined ? { nature: line.nature } : {}),
            ...(line.durationValue !== undefined ? { durationValue: line.durationValue } : {}),
            ...(line.durationUnit !== undefined ? { durationUnit: line.durationUnit } : {}),
            notes: line.notes,
            purpose: line.purpose,
            estimatedUnitAmount: line.estimatedUnitAmount,
            ...(line.currency !== undefined ? { currency: this.normalizeCurrency(line.currency) } : {}),
            url: line.url?.trim() || null,
          },
          update: {
            qty: { increment: line.qty },
            // Re-adding changes the line, so its old verdict no longer applies
            // — same reset as updateItem. A line rejected on a send-back stayed
            // REJECTED after the creator re-added it, and was silently skipped
            // at routing.
            reviewStatus: BomLineReviewStatus.PENDING,
            reviewNote: null,
            ...(line.durationValue !== undefined ? { durationValue: line.durationValue } : {}),
            ...(line.durationUnit !== undefined ? { durationUnit: line.durationUnit } : {}),
            ...(line.notes !== undefined ? { notes: line.notes } : {}),
            ...(line.purpose !== undefined ? { purpose: line.purpose } : {}),
            ...(line.estimatedUnitAmount !== undefined ? { estimatedUnitAmount: line.estimatedUnitAmount } : {}),
            ...(line.currency !== undefined ? { currency: this.normalizeCurrency(line.currency) } : {}),
            ...(line.url !== undefined ? { url: line.url?.trim() || null } : {}),
          },
        });
      }
      await tx.bomList.update({ where: { id }, data: { updatedAt: new Date() } });
      // One audit row per add-items call (not per item — keeps timeline
      // readable when bulk-adding 200 lines). Captures the delta.
      const summary =
        added > 0 && incremented > 0 ? `Added ${added} items, incremented ${incremented}`
        : added > 0                  ? `Added ${added} item${added === 1 ? '' : 's'}`
        :                              `Updated ${incremented} item${incremented === 1 ? '' : 's'}`;
      await this.writeAudit(tx, id, 'ITEMS_EDITED', currentUser.id, summary, {
        added,
        incremented,
        inventoryItemIds: ids,
      });
    });
    const fresh = await this.findOne(currentUser, id);
    return { ...fresh, _stats: { added, incremented } };
  }

  /**
   * Edit a single inventory-line's qty / notes / purpose / estimated price.
   */
  async updateItem(currentUser: AuthenticatedUser, id: string, itemId: string, dto: UpdateBomListItemDto) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'edit');

    const line = await this.prisma.bomListItem.findUnique({ where: { id: itemId } });
    if (!line || line.bomListId !== id) {
      throw new NotFoundException('BOM line not found on this list.');
    }

    const data: any = {};
    if (dto.qty !== undefined) data.qty = dto.qty;
    if (dto.nature !== undefined) data.nature = dto.nature;
    if (dto.durationValue !== undefined) data.durationValue = dto.durationValue;
    if (dto.durationUnit !== undefined) data.durationUnit = dto.durationUnit;
    if (dto.notes !== undefined) data.notes = dto.notes;
    if (dto.purpose !== undefined) data.purpose = dto.purpose;
    if (dto.estimatedUnitAmount !== undefined) data.estimatedUnitAmount = dto.estimatedUnitAmount;
    if (dto.currency !== undefined) data.currency = this.normalizeCurrency(dto.currency);
    // URL passes through to the spawned IndentItem when this line ends up
    // routing to procurement. Empty string normalises to null so the cell
    // visibly clears in the UI when the user removes it.
    if (dto.url !== undefined) data.url = dto.url?.trim() || null;
    if (Object.keys(data).length === 0) return line;

    // Editing a previously-reviewed line drops its stale verdict. A line the
    // reviewer had REJECTED (e.g. on a returnForRevision bounce) would
    // otherwise stay skipped at routeBom() even after the creator fixed it,
    // and a stale APPROVED would wrongly pre-clear the edited line. Reset to
    // PENDING so the next review looks at it fresh. No-op when already PENDING.
    if (line.reviewStatus !== BomLineReviewStatus.PENDING) {
      data.reviewStatus = BomLineReviewStatus.PENDING;
      data.reviewNote = null;
    }

    return this.prisma.bomListItem.update({ where: { id: itemId }, data });
  }

  /**
   * Remove an inventory line from a DRAFT list.
   */
  async removeItem(currentUser: AuthenticatedUser, id: string, itemId: string) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'remove items from');

    const line = await this.prisma.bomListItem.findUnique({
      where: { id: itemId },
      include: { inventoryItem: { select: { name: true } } },
    });
    if (!line || line.bomListId !== id) {
      throw new NotFoundException('BOM line not found on this list.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.bomListItem.delete({ where: { id: itemId } });
      await this.writeAudit(
        tx, id, 'ITEMS_EDITED', currentUser.id,
        `Removed ${line.inventoryItem.name}`,
        { removed: [{ inventoryItemId: line.inventoryItemId, name: line.inventoryItem.name }] },
      );
    });
    return { ok: true };
  }

  // ---- Custom items (procurement-bound, user-typed lines) -----------------

  /**
   * Add a custom item — something not in our inventory catalog — to a DRAFT
   * list. At submit time these are bundled into the procurement indent.
   */
  async addCustomItem(currentUser: AuthenticatedUser, id: string, dto: CreateBomListCustomItemDto) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'add custom items to');

    if (!dto.name?.trim()) {
      throw new BadRequestException('Custom item name is required.');
    }
    if (!dto.unit?.trim()) {
      throw new BadRequestException('Custom item unit is required.');
    }

    return this.prisma.$transaction(async (tx) => {
      const custom = await tx.bomListCustomItem.create({
        data: {
          bomListId: id,
          name: dto.name.trim(),
          qty: dto.qty,
          unit: dto.unit.trim(),
          estimatedUnitAmount: dto.estimatedUnitAmount,
          currency: this.normalizeCurrency(dto.currency),
          category: dto.category,
          description: dto.description,
          partNumber: dto.partNumber,
          url: dto.url,
          purpose: dto.purpose,
        },
      });
      // Touch parent so updatedAt reflects the edit.
      await tx.bomList.update({ where: { id }, data: { updatedAt: new Date() } });
      await this.writeAudit(
        tx, id, 'ITEMS_EDITED', currentUser.id,
        `Added custom item ${custom.name}`,
        { addedCustom: [{ name: custom.name, qty: Number(custom.qty), unit: custom.unit }] },
      );
      return custom;
    });
  }

  /**
   * Edit a custom line.
   */
  async updateCustomItem(currentUser: AuthenticatedUser, id: string, customItemId: string, dto: UpdateBomListCustomItemDto) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'edit custom items on');

    const line = await this.prisma.bomListCustomItem.findUnique({ where: { id: customItemId } });
    if (!line || line.bomListId !== id) {
      throw new NotFoundException('Custom item not found on this list.');
    }

    const data: any = {};
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.qty !== undefined) data.qty = dto.qty;
    if (dto.unit !== undefined) data.unit = dto.unit.trim();
    if (dto.estimatedUnitAmount !== undefined) data.estimatedUnitAmount = dto.estimatedUnitAmount;
    if (dto.currency !== undefined) data.currency = this.normalizeCurrency(dto.currency);
    if (dto.category !== undefined) data.category = dto.category;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.partNumber !== undefined) data.partNumber = dto.partNumber;
    if (dto.url !== undefined) data.url = dto.url;
    if (dto.purpose !== undefined) data.purpose = dto.purpose;
    if (Object.keys(data).length === 0) return line;

    // Same stale-verdict reset as updateItem — a fixed REJECTED custom line
    // must re-enter review as PENDING instead of staying skipped at routing.
    if (line.reviewStatus !== BomLineReviewStatus.PENDING) {
      data.reviewStatus = BomLineReviewStatus.PENDING;
      data.reviewNote = null;
    }

    return this.prisma.bomListCustomItem.update({ where: { id: customItemId }, data });
  }

  /**
   * Remove a custom line from a DRAFT list.
   */
  async removeCustomItem(currentUser: AuthenticatedUser, id: string, customItemId: string) {
    const list = await this.prisma.bomList.findUnique({ where: { id } });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'remove custom items from');

    const line = await this.prisma.bomListCustomItem.findUnique({ where: { id: customItemId } });
    if (!line || line.bomListId !== id) {
      throw new NotFoundException('Custom item not found on this list.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.bomListCustomItem.delete({ where: { id: customItemId } });
      await this.writeAudit(
        tx, id, 'ITEMS_EDITED', currentUser.id,
        `Removed custom item ${line.name}`,
        { removedCustom: [{ name: line.name }] },
      );
    });
    return { ok: true };
  }

  /**
   * Re-raise a single rejected (or otherwise concluded) ComponentRequest
   * spawned from this BOM. Common case: the original was rejected because
   * the requested qty was wrong / spec was off, so the requester wants to
   * try again with a tweak — without rebuilding the whole BOM.
   *
   * Behaviour:
   *   - Loads the parent BOM + the rejected request, validates ownership
   *     and that the request really belongs to this BOM.
   *   - Spawns a fresh ComponentRequest using the BOM's metadata (project,
   *     department, nature, duration, responsible persons) so the
   *     re-raised request looks identical to the original except for the
   *     adjusted qty / new context.
   *   - Stamps the new request's bomListId so it shows up in the same
   *     status rollup. The OLD rejected request stays — it's audit.
   *   - Optional `reason` is attached to the new request's notes field
   *     so the manager understands why we're trying again.
   *
   * Only the requester (or an admin) can re-raise. The new request goes
   * through the normal approval flow — auto-approve still applies if the
   * item's category has it; otherwise manager re-reviews fresh.
   */
  async reraiseRequest(
    currentUser: AuthenticatedUser,
    id: string,
    reqId: string,
    body: { qty?: number; reason?: string },
  ) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    // Only an approved BOM's lines can be re-raised. Without this, a re-raise
    // after a revoke created an APPROVED request on a BOM that was back in the
    // approval queue — and the re-approval then spawned a second one.
    if (!canReraiseOnBom(list.status)) {
      throw new BadRequestException(
        `Cannot re-raise on ${list.serialNo} — it is ${list.status}. Only an approved BOM's lines can be re-raised.`,
      );
    }

    const original = await this.prisma.componentRequest.findUnique({
      where: { id: reqId },
      include: { inventoryItem: { select: { id: true, name: true, unit: true } } },
    });
    if (!original) throw new NotFoundException('Original request not found.');
    if (original.bomListId !== id) {
      throw new BadRequestException('That request does not belong to this BOM.');
    }
    // Only let users re-raise concluded requests — re-raising while the
    // original is still PENDING or in flight would create a duplicate
    // and confuse the manager. REJECTED is the primary case; DISPOSED
    // / RETURNED also OK if they want to re-borrow.
    const reraisableStates = new Set(['REJECTED', 'DISPOSED', 'CONSUMED', 'RETURNED']);
    if (!reraisableStates.has(original.status)) {
      throw new BadRequestException(
        `Cannot re-raise REQ in state ${original.status}. Only rejected / closed requests can be re-raised.`,
      );
    }

    const newQty = body.qty !== undefined ? Number(body.qty) : Number(original.qtyRequested);
    if (!Number.isFinite(newQty) || newQty <= 0) {
      throw new BadRequestException('Re-raise qty must be a positive number.');
    }

    const respIds = list.responsiblePersons.map(r => r.userId);

    const created = await this.prisma.$transaction(async (tx) => {
      // Lock the BOM row so two re-raises of the same line (a double-click, or
      // two tabs) queue up here instead of both passing the checks below.
      // Raw FOR UPDATE because Prisma has no locking read; it also re-reads the
      // status under the lock, in case a revoke landed after the check above.
      const locked = await tx.$queryRaw<{ status: BomListStatus }[]>`
        SELECT status FROM "BomList" WHERE id = ${list.id} AND "deletedAt" IS NULL FOR UPDATE`;
      if (!locked[0] || !canReraiseOnBom(locked[0].status)) {
        throw new ConflictException(`${list.serialNo} just changed state. Refresh and try again.`);
      }
      // One live request per BOM line. Re-raise used to check only the
      // original's state, so calling it N times produced N requests.
      const live = await tx.componentRequest.findFirst({
        where: {
          bomListId: list.id,
          inventoryItemId: original.inventoryItemId,
          deletedAt: null,
          status: { in: [...LIVE_REQUEST_STATUSES] },
        },
        select: { serialNo: true, status: true },
      });
      if (live) {
        throw new ConflictException(
          `${original.inventoryItem?.name ?? 'This item'} already has a live request on ${list.serialNo} (${live.serialNo}, ${live.status}). Edit or close that one instead of re-raising.`,
        );
      }

      // Re-raise inherits the BomListItem's own duration when present so
      // a per-line "rent solder station for 5 days" override survives
      // re-raise. Falls back to list-level otherwise (rare path: BOM
      // didn't have the original line anymore).
      const sourceLine = await tx.bomListItem.findFirst({
        where: { bomListId: list.id, inventoryItemId: original.inventoryItemId! },
        select: { durationValue: true, durationUnit: true },
      });
      const reraiseDurationValue = sourceLine?.durationValue ?? list.durationValue;
      const reraiseDurationUnit = sourceLine?.durationUnit ?? list.durationUnit;
      const req = await this.requestsService.createInTx(
        tx,
        currentUser,
        {
          inventoryItemId: original.inventoryItemId!,
          qtyRequested: newQty,
          projectId: list.projectId,
          departmentId: list.departmentId,
          // Re-use the original request's nature so the loan-window
          // contract stays consistent with what was originally agreed.
          nature: original.nature,
          durationValue: reraiseDurationValue,
          durationUnit: reraiseDurationUnit,
          responsiblePersonIds: respIds,
        },
        { bomListId: list.id, suppressManagerNotifications: false },
      );

      // NOTE: body.reason is captured by the UI for the user's own record
      // but isn't persisted on the new request — ComponentRequest has no
      // free-text `notes` field today. The original REJECTED request is
      // still visible in the rollup as the audit trail. If we need to
      // surface the reason to the reviewing manager later, the cleanest
      // path is a new ComponentRequestAuditEvent row rather than
      // shoehorning into an existing field.
      return req;
    });

    return created;
  }

  /**
   * Recall a SUBMITTED BOM back to DRAFT — only while no approver has acted.
   *
   * Deferred-split architecture: at SUBMITTED there are no spawned
   * ComponentRequests or Indents yet (those only appear at ROUTED). So
   * recall just flips status back to DRAFT, clears submittedAt, and writes
   * an audit entry. The instant the BOM advances past SUBMITTED (to
   * MANAGER_APPROVED or beyond), recall is no longer allowed — the
   * requester would have to ask the reviewer to reject so they can fix
   * and open a fresh BOM.
   */
  async recall(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: { id: true, serialNo: true, status: true, createdById: true },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    if (list.status !== BomListStatus.SUBMITTED) {
      throw new BadRequestException(
        `Cannot recall ${list.serialNo} — only SUBMITTED BOMs can be recalled. Currently ${list.status}. Once an approver has acted, you can't pull it back.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      // Race-safe: if a manager approves in the same instant, the
      // updateMany will hit zero rows and we surface a conflict instead
      // of silently downgrading an approved BOM.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.SUBMITTED },
        data: { status: BomListStatus.DRAFT, submittedAt: null },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `Cannot recall ${list.serialNo} — someone just acted on it. Refresh and try again.`,
        );
      }
      // Reset any per-line review verdicts back to PENDING. A recall pulls the
      // BOM into a fresh edit cycle, so stale APPROVED/REJECTED stamps must not
      // survive: a line the reviewer had REJECTED would otherwise be silently
      // skipped at routeBom() even after the requester fixed it, and a stale
      // APPROVED would wrongly pre-clear an edited line. Approval-inheritance
      // across versions (keeping prior verdicts) is deferred Phase-2 work; until
      // then the correct, safe behaviour is a clean slate on every recall.
      await tx.bomListItem.updateMany({
        where: { bomListId: id },
        data: { reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
      });
      await tx.bomListCustomItem.updateMany({
        where: { bomListId: id },
        data: { reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
      });
      await this.writeAudit(tx, id, 'RECALLED', currentUser.id);
    });

    return this.findOne(currentUser, id);
  }

  /**
   * Revise a ROUTED BOM — pull it back to DRAFT so the creator can edit it
   * one more time, allowed until procurement's quote is done (see
   * isRevisable / the REVISABLE_* sets).
   *
   * This is the "edit-after-route" path. A ROUTED BOM has already spawned
   * downstream artefacts (in-stock ComponentRequests + at most one bundled
   * Indent), so revise tears those down before re-opening the BOM:
   *
   *   1) Re-assert the window inside the tx (race-safe claim from ROUTED).
   *   2) LEAN-cancel the spawned indent (if any): status → CANCELLED with a
   *      reason, supersede its in-flight (DRAFT/SUBMITTED) quotations, write
   *      an IndentStatusLog row. We deliberately DON'T call the full
   *      indents.updateStatus cancel — the window guarantees the indent is
   *      pre-payment with no back-orders/refunds, so its heavy cascade
   *      (refund tracking, back-order unlink, multi-role fan-out) is dead
   *      weight here.
   *   3) REJECT every un-issued spawned ComponentRequest (the window
   *      guarantees none are issued). REJECTED is the codebase's "cancel"
   *      verb for a request — there is no CANCELLED RequestStatus.
   *   4) Pull the BOM back to DRAFT, bump `version`, CLEAR the manager-approval
   *      stamp, set `approvalInherited = false`, clear `routedAt`. The next
   *      submit() therefore re-enters the normal manager queue — edits after
   *      approval are ALWAYS re-reviewed (no auto-route).
   *   5) Reset every per-line review verdict to PENDING (like recall()), so a
   *      previously REJECTED/APPROVED line gets a clean fresh review.
   *   6) Write a REVISED audit entry recording what was torn down + the bump.
   *
   * Why no approval inheritance: letting an edited BOM ride its prior sign-off
   * was a fraud vector — a requester could get a cheap BOM approved, revise it
   * to inflate qty/price/items, and route it straight through unreviewed. The
   * teardown (cancel indent + un-issued requests) is the only thing revise()
   * keeps over a plain recall(); the approval itself does not carry over.
   */
  async revise(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
          // cancellationReason / rejectionReason are what isSupersededByRevision
          // reads to filter out prior-revision debris. The READ paths select
          // them; these WRITE paths did not, so every superseded artefact
          // looked live to isRevisable() and a BOM that had already been
          // revised once could never be revised again.
        spawnedIndents: {
          where: { deletedAt: null },
          select: { id: true, serialNo: true, status: true, cancellationReason: true },
        },
        spawnedRequests: {
          where: { deletedAt: null },
          select: { id: true, status: true, rejectionReason: true },
        },
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);

    // Window gate — specific errors per failure mode.
    if (list.status !== BomListStatus.ROUTED) {
      throw new BadRequestException(
        `Cannot revise ${list.serialNo} — only an approved BOM can be revised. Currently ${list.status}.`,
      );
    }
    if (!this.isRevisable(list)) {
      throw new BadRequestException(
        `Cannot revise ${list.serialNo} — the edit window has closed. Procurement has begun quoting/paying the indent, or inventory has issued an in-stock item. Editing is only possible until the quote is done.`,
      );
    }

    const fromVersion = list.version;
    const toVersion = list.version + 1;
    const indent = liveSpawnedIndent(list.spawnedIndents);
    // Candidates only — tearDownSpawnedRequests re-reads their status inside
    // the transaction and skips any that were issued in the meantime.
    const requestIdsToReject = list.spawnedRequests
      .filter((r) => r.status !== RequestStatus.REJECTED)
      .map((r) => r.id);

    await this.prisma.$transaction(async (tx) => {
      // Race-safe: only flip if STILL ROUTED. If a concurrent action moved it
      // (inventory issued, procurement quoted) the claim hits zero rows.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.ROUTED },
        data: {
          status: BomListStatus.DRAFT,
          version: toVersion,
          // Edits after approval MUST be re-reviewed. A revised BOM does NOT
          // inherit its prior sign-off — that was a fraud vector (get a cheap
          // BOM approved, then revise to inflate it and route unreviewed).
          // Clear the flag AND the approval stamp so the re-submit re-enters
          // the normal manager queue, exactly like a first-time submit.
          approvalInherited: false,
          managerApprovedById: null,
          managerApprovedAt: null,
          routedAt: null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `Cannot revise ${list.serialNo} — its state just changed. Refresh and try again.`,
        );
      }

      // 0) Seal the outgoing version (the routed v${fromVersion}) BEFORE the
      //    review verdicts are reset below — the snapshot must keep the
      //    APPROVED stamps the version actually carried so the dropdown can
      //    replay it faithfully.
      await this.captureVersionSnapshot(
        tx,
        id,
        fromVersion,
        `Revised — v${fromVersion} sealed before reopening as v${toVersion}.`,
        currentUser.id,
      );

      // 1) Lean-cancel the spawned indent.
      if (indent) {
        const reason = `BOM ${list.serialNo} revised by ${currentUser.name} — ${supersededByRevisionNote(toVersion)}. This indent is cancelled; a fresh indent will be raised when the revised BOM is re-submitted.`;
        // Re-assert the indent is still pre-payment as part of the claim, so a
        // concurrent procurement action can't slip a payment in under us.
        const cancelClaim = await tx.indent.updateMany({
          where: { id: indent.id, status: { in: [...REVISABLE_INDENT_STATUSES] } },
          data: { status: IndentStatus.CANCELLED, cancellationReason: reason },
        });
        if (cancelClaim.count !== 1) {
          throw new ConflictException(
            `Cannot revise ${list.serialNo} — indent ${indent.serialNo} just advanced past the quoting stage. Refresh and try again.`,
          );
        }
        // Supersede in-flight quotations so procurement's working drafts don't
        // dangle against a cancelled indent.
        await tx.quotation.updateMany({
          where: { indentId: indent.id, status: { in: ['DRAFT', 'SUBMITTED'] } },
          data: { status: 'SUPERSEDED' },
        });
        // Timeline row on the indent itself.
        await tx.indentStatusLog.create({
          data: {
            indentId: indent.id,
            fromStatus: indent.status,
            toStatus: IndentStatus.CANCELLED,
            changedById: currentUser.id,
            notes: reason,
          },
        });
      }

      // 2) Reject every un-issued spawned ComponentRequest. (No CANCELLED
      //    RequestStatus exists — REJECTED is the cancel verb; approvedBy is
      //    reused as the actor, mirroring the normal reject path.)
      const torn = await this.tearDownSpawnedRequests(
        tx,
        requestIdsToReject,
        `BOM ${list.serialNo} revised — request cancelled (${supersededByRevisionNote(toVersion)}).`,
        currentUser,
        `revise ${list.serialNo}`,
      );

      // 3) Reset every per-line review verdict back to PENDING. The revised
      //    version goes back for a FRESH manager review, so stale
      //    APPROVED/REJECTED stamps must not survive (a REJECTED line would be
      //    silently skipped at re-route; an APPROVED line would wrongly
      //    pre-clear an edited row). Mirrors recall()'s clean-slate reset.
      await tx.bomListItem.updateMany({
        where: { bomListId: id },
        data: { reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
      });
      await tx.bomListCustomItem.updateMany({
        where: { bomListId: id },
        data: { reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
      });

      // 4) Audit the revise on the BOM timeline.
      await this.writeAudit(
        tx,
        id,
        'REVISED',
        currentUser.id,
        `Pulled back to DRAFT for editing as v${toVersion}. Re-submitting requires a fresh manager approval — edits are NOT sent for fulfillment until it is approved again.`,
        {
          fromVersion,
          toVersion,
          // Serial only — human-readable for the timeline. The raw cuid adds
          // no audit value (the indent's own IndentStatusLog records the
          // cancellation) and renders as noise in the diff list.
          cancelledIndentSerial: indent?.serialNo ?? null,
          ...torn.auditDiff,
        },
      );
    });

    // Best-effort notifications outside the tx — the state is already
    // committed, so a failed notification logs instead of 500-ing the action.
    // Only ping Procurement if the indent had actually reached their queue
    // (past PENDING) — otherwise it's an indent they never saw, so a
    // "cancelled" notice is contextless noise.
    if (indent && procurementHasSeenIndent(indent.status)) {
      const procurement = await this.prisma.user.findMany({
        where: { role: 'PROCUREMENT', isActive: true, deletedAt: null },
        select: { id: true },
      });
      try {
        await this.notifications.createManyNotifications(
          procurement.map((p: { id: string }) => ({
            userId: p.id,
            type: 'WARNING' as const,
            title: `Indent cancelled — ${indent.serialNo}`,
            message: `Cancelled — ${currentUser.name} is revising BOM ${list.serialNo}. A new indent follows on resubmit.`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
        );
      } catch (err) {
        console.error(`[BomLists.revise] notify procurement failed for ${list.serialNo}:`, err);
      }
    }
    // Responsible persons + creator: the BOM is back in editing.
    const watchers = new Set<string>(list.responsiblePersons.map((r) => r.userId));
    watchers.add(list.createdById);
    watchers.delete(currentUser.id);
    try {
      await this.notifications.createManyNotifications(
        [...watchers].map((uid) => ({
          userId: uid,
          type: 'INFO' as const,
          title: `BOM reopened for editing — ${list.serialNo}`,
          message: `${currentUser.name} reopened it for changes (v${toVersion}). Back in draft; resubmit to continue.`,
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        })),
      );
    } catch (err) {
      console.error(`[BomLists.revise] notify watchers failed for ${list.serialNo}:`, err);
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Submit a DRAFT BOM for review.
   *
   * Deferred-split architecture: this does NOT spawn ComponentRequests or
   * Indents anymore — that happens inside routeBom() after the final
   * approval clears. Submit just:
   *   1) Validates the list (has items, has responsible persons).
   *   2) Computes + snapshots estimatedGrandTotal + procurementSubtotal
   *      so the CEO-threshold check is a fast scalar read later.
   *   3) Flips status DRAFT → SUBMITTED, stamps submittedAt.
   *   4) Writes a SUBMITTED audit entry.
   *   5) Notifies the creator's direct managers (or dept admins if no
   *      direct manager) so the BOM lands in their approval queue.
   *
   * Reviewers now see ONE BOM in their queue, not N component requests
   * scattered alongside an indent. The split happens at routeBom().
   */
  async submit(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            inventoryItem: { select: { id: true, name: true, category: true, unit: true, stock: true } },
          },
        },
        customItems: true,
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    this.assertOwnerOrAdmin(currentUser, list.createdById);
    this.assertDraft(list.status, 'submit');

    const totalLines = list.items.length + list.customItems.length;
    if (totalLines === 0) {
      throw new BadRequestException(`Cannot submit an empty list. Add items to ${list.serialNo} first.`);
    }

    const respIds = list.responsiblePersons.map(r => r.userId);
    if (respIds.length === 0) {
      throw new BadRequestException(`At least one responsible person is required to submit ${list.serialNo}.`);
    }

    // Vendor URL is ADVISORY when MISSING — a blank link never blocks submit.
    // A sourcing link helps procurement, so the editor surfaces an amber caution
    // when a procurement-bound line has none, but we don't hard-fail: if a line
    // reaches procurement blank, IndentItemsService coerces `url || ''` and the
    // buyer fills it in. Forcing a URL on every line was friction with no upside.
    //
    // A DUPLICATE URL, however, is a HARD block. No two distinct products can
    // legitimately share the same vendor page, so a repeat is almost certainly a
    // copy-paste slip that would send procurement to buy the wrong thing twice.
    // We only check procurement-bound lines (short-stock inventory + custom) —
    // in-stock lines are issued from inventory and never reach a buyer.
    const norm = (u?: string | null) => String(u || '').trim().toLowerCase();
    const seenUrls = new Map<string, string>();
    const dupCheck: { url: string; label: string }[] = [];
    for (const l of list.items) {
      if (Number(l.qty) > Number(l.inventoryItem?.stock ?? 0)) {
        const n = norm(l.url);
        if (n) dupCheck.push({ url: n, label: l.inventoryItem?.name || 'inventory line' });
      }
    }
    for (const c of list.customItems) {
      const n = norm(c.url);
      if (n) dupCheck.push({ url: n, label: c.name });
    }
    for (const { url, label } of dupCheck) {
      const prev = seenUrls.get(url);
      if (prev) {
        throw new BadRequestException(
          `Duplicate vendor URL on ${list.serialNo}: "${label}" and "${prev}" point to the same link. No two products can share a vendor URL — fix one before submitting.`,
        );
      }
      seenUrls.set(url, label);
    }

    // Snapshot totals at submit time. procurementSubtotal drives the CEO
    // gate at the threshold check — in-stock pulls never need CEO review
    // regardless of size, so they're excluded.
    const totals = this.computeTotals(list.items, list.customItems);

    // Approver-level self-service fast-path. A MANAGER or ADMIN submitting
    // THEIR OWN BOM doesn't need a separate approver: BOM approval is a
    // single manager/admin sign-off, and the model explicitly exempts an
    // approver from approving their own request ("if it's the manager
    // themselves raising it, they need not approve themselves"). So we
    // approve + route in one shot and send the other stakeholders an FYI
    // instead of parking it in an approval queue.
    //
    // This applies REGARDLESS of whether the BOM has a procurement path.
    // If it spawns an indent, that indent still runs the full normal
    // procurement cycle (quote → tech → CEO above threshold → finance) on
    // its own — the BOM-level self-exemption only skips the BOM's single
    // approval, never the indent's downstream gates.
    //
    // Scope rules, each load-bearing:
    //   - role ∈ {MANAGER, ADMIN}: regular USER / LAB submitters still need
    //     a manager/admin sign-off. SUPER_ADMIN / FINANCE / etc. can't raise
    //     BOMs at all (blocked at the controller), so never reach here.
    //   - createdById === submitter: assertOwnerOrAdmin lets an ADMIN submit
    //     on someone else's behalf; a third party's BOM must follow ITS
    //     creator's normal approval path, not auto-route off an admin click.
    //     (For MANAGER this is already implied — a manager only clears
    //     assertOwnerOrAdmin as the owner — but we assert it for both.)
    const isApproverLevelCreator =
      (currentUser.role === UserRole.MANAGER || currentUser.role === UserRole.ADMIN) &&
      currentUser.id === list.createdById;
    // The ONLY auto-route is the self-exempt path above (an approval-level role
    // raising their own BOM doesn't approve themselves). There is deliberately
    // no "inherited approval" bypass: a revised BOM (edit-after-route) clears
    // its sign-off in revise(), so it always re-enters the normal manager queue
    // here — edits after approval are never routed unreviewed.
    const autoRoute = isApproverLevelCreator;

    if (autoRoute) {
      const now = new Date();
      const routedInfo = await this.prisma.$transaction(async (tx) => {
        // Claim straight from DRAFT (same race-guard as the normal path) and
        // land at MANAGER_APPROVED — the BOM never rests at SUBMITTED. Stamp
        // the creator as their own approver so routeBom's ComponentRequests
        // get a real approvedBy and the timeline reads conventionally.
        const claim = await tx.bomList.updateMany({
          where: { id, status: BomListStatus.DRAFT },
          data: {
            status: BomListStatus.MANAGER_APPROVED,
            submittedAt: now,
            // Self-exempt path stamps the creator as their own approver so
            // routeBom's ComponentRequests get a real approvedBy.
            managerApprovedById: currentUser.id,
            managerApprovedAt: now,
            approvalInherited: false,
            estimatedGrandTotal: totals.estimatedGrandTotal,
            procurementSubtotal: totals.procurementSubtotal,
          },
        });
        if (claim.count !== 1) {
          throw new ConflictException(`${list.serialNo} is no longer in DRAFT — refresh and try again.`);
        }
        await this.writeAudit(tx, id, 'SUBMITTED', currentUser.id, undefined, {
          estimatedGrandTotal: totals.estimatedGrandTotal,
          procurementSubtotal: totals.procurementSubtotal,
          itemCount: list.items.length,
          customItemCount: list.customItems.length,
        });
        await this.writeAudit(
          tx,
          id,
          'MANAGER_APPROVED',
          currentUser.id,
          `Self-approved — raised by an approval-level role (${currentUser.role}); no separate approval required. Any procurement lines are sent to procurement as their own indent.`,
        );
        return this.routeBom(tx, id, currentUser);
      });

      // Best-effort notifications, outside the tx: creator + managers + dept
      // admins + super-admins + inventory all get an FYI (no approval task).
      await this.notifyRouted(list, currentUser, routedInfo, { selfRouted: true });
      return this.findOne(currentUser, id);
    }

    await this.prisma.$transaction(async (tx) => {
      // Race-safe flip: if the creator double-clicked submit, the second
      // updateMany hits zero rows and we surface a clean conflict.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.DRAFT },
        data: {
          status: BomListStatus.SUBMITTED,
          submittedAt: new Date(),
          estimatedGrandTotal: totals.estimatedGrandTotal,
          procurementSubtotal: totals.procurementSubtotal,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(`${list.serialNo} is no longer in DRAFT — refresh and try again.`);
      }
      await this.writeAudit(tx, id, 'SUBMITTED', currentUser.id, undefined, {
        estimatedGrandTotal: totals.estimatedGrandTotal,
        procurementSubtotal: totals.procurementSubtotal,
        itemCount: list.items.length,
        customItemCount: list.customItems.length,
      });
    });

    // Notify approvers OUTSIDE the transaction so a slow notification
    // pipeline can never roll back the status flip. Approvers = creator's
    // direct managers, falling back to dept admins (same fan-out the
    // single-request flow uses for its category-gated approver).
    const approverIds = await this.collectManagerApprovers(currentUser.id, list.departmentId);
    const itemSummary = list.items.length > 0
      ? `${list.items.length} inventory item${list.items.length === 1 ? '' : 's'}`
      : '';
    const customSummary = list.customItems.length > 0
      ? `${list.customItems.length} custom item${list.customItems.length === 1 ? '' : 's'}`
      : '';
    const summary = [itemSummary, customSummary].filter(Boolean).join(' + ');
    // Resubmission vs first submission — drives distinct notification copy so
    // an approver can tell a fresh BOM apart from one they already bounced
    // back. Same signal the editor's "Resubmit" button uses:
    //   • version > 1            → revised (revise / indent-bounce bump it); OR
    //   • a line carries a non-PENDING verdict → an approver sent it back for
    //     revision, which keeps the BOM at v1 but PRESERVES the per-line
    //     APPROVED/REJECTED verdicts (the creator fixes the flagged ones).
    const isResubmission =
      list.version > 1 ||
      list.items.some((i) => i.reviewStatus && i.reviewStatus !== BomLineReviewStatus.PENDING) ||
      list.customItems.some((c) => c.reviewStatus && c.reviewStatus !== BomLineReviewStatus.PENDING);
    const notifTitle = isResubmission
      ? `BOM resubmitted for approval — ${list.serialNo}`
      : `BOM awaiting approval — ${list.serialNo}`;
    // Copy note: don't name a specific page here. This one string fans out to
    // BOTH the creator's manager (whose BOM approvals live on "Team Approvals")
    // AND, as a fallback, dept admins (whose page is "Approvals") — so any fixed
    // page name is wrong for one audience. Clicking the notification already
    // deep-links each role to the right page (see buildClickTargetUrl,
    // NotificationsPage.tsx), so "Open it to (re-)review" is enough.
    const notifMessage = isResubmission
      ? `${currentUser.name} resubmitted ${list.serialNo} '${list.name}' (${summary}) after revision. Open it to re-review.`
      : `${currentUser.name} submitted ${list.serialNo} '${list.name}' (${summary}). Open it to review.`;
    // Notifications are best-effort — the state transition has already
    // committed. If a downstream notification fails (queue down, slow
    // network), surface a log line instead of 500-ing the action.
    try {
      await this.notifications.createManyNotifications(
        [...approverIds]
          .filter((approverId) => approverId !== currentUser.id)
          .map((approverId) => ({
            userId: approverId,
            type: 'APPROVAL' as const,
            title: notifTitle,
            message: notifMessage,
            relatedEntityId: list.id,
            relatedEntityType: 'BOM_LIST',
          })),
      );
    } catch (err) {
      console.error(`[BomLists.submit] notify approvers failed for ${list.serialNo}:`, err);
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Approve a SUBMITTED BOM. BOM approval is a SINGLE stage — one
   * manager/admin sign-off clears the whole BOM and routes it in the
   * same transaction (SUBMITTED → MANAGER_APPROVED → ROUTED in one shot;
   * the BOM never rests at MANAGER_APPROVED).
   *
   * Authorised callers (see assertCanApprove):
   *   - A direct manager of the creator (ManagerUser link).
   *   - A department admin on the BOM's department.
   *   - SUPER_ADMIN (always; oversight/fallback authority).
   * A creator can never approve their own BOM here — approver-level
   * creators get the self-exempt fast-path at submit() instead.
   *
   * Routing splits the BOM into in-stock ComponentRequests (issued from
   * inventory) + at most one bundled Indent for the out-of-stock/custom
   * lines. The BOM approval covers the "should we do this" decision; the
   * spawned indent then runs the FULL normal procurement cycle on its own
   * (quote → tech → CEO above threshold → finance → payment).
   *
   * Race-safe: claims via updateMany(where: status=SUBMITTED) so two
   * approvers clicking at the same instant don't both succeed.
   */

  /**
   * Apply a reviewer's in-slip edits (qty tweaks + added catalog/custom lines)
   * to a SUBMITTED BOM inside the caller's transaction, returning a
   * human-readable diff for the requester's notification. Edited/added lines
   * get their review verdict reset to PENDING so a line the manager just fixed
   * isn't skipped as REJECTED at routing. Writes one ITEMS_EDITED audit row.
   * No-op (empty diff) when nothing is supplied.
   */
  private async applyReviewerEdits(
    tx: Prisma.TransactionClient,
    listId: string,
    edits: ReviewerEditsDto | undefined,
    actorId: string,
  ): Promise<{ lines: string[] }> {
    const lines: string[] = [];
    if (!edits) return { lines };
    const qtyUpdates = edits.qtyUpdates ?? [];
    const customQtyUpdates = edits.customQtyUpdates ?? [];
    const newItems = edits.newItems ?? [];
    const newCustomItems = edits.newCustomItems ?? [];
    if (!qtyUpdates.length && !customQtyUpdates.length && !newItems.length && !newCustomItems.length) {
      return { lines };
    }

    // Catalog-line qty changes.
    for (const u of qtyUpdates) {
      const line = await tx.bomListItem.findUnique({
        where: { id: u.itemId },
        include: { inventoryItem: { select: { name: true } } },
      });
      if (!line || line.bomListId !== listId) {
        throw new BadRequestException('An edited line was not found on this BOM.');
      }
      const from = Number(line.qty);
      if (from !== u.qty) {
        await tx.bomListItem.update({
          where: { id: u.itemId },
          data: { qty: u.qty, reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
        });
        lines.push(`${line.inventoryItem?.name ?? 'item'} qty ${from} → ${u.qty}`);
      }
    }

    // Custom-line qty changes.
    for (const u of customQtyUpdates) {
      const line = await tx.bomListCustomItem.findUnique({ where: { id: u.customItemId } });
      if (!line || line.bomListId !== listId) {
        throw new BadRequestException('An edited custom line was not found on this BOM.');
      }
      const from = Number(line.qty);
      if (from !== u.qty) {
        await tx.bomListCustomItem.update({
          where: { id: u.customItemId },
          data: { qty: u.qty, reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
        });
        lines.push(`${line.name} qty ${from} → ${u.qty}`);
      }
    }

    // Newly-added catalog items (upsert: increments if the line already exists).
    if (newItems.length) {
      const ids = Array.from(new Set(newItems.map((i) => i.inventoryItemId)));
      const inv = await tx.inventoryItem.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, departmentId: true, isShared: true },
      });
      if (inv.length !== ids.length) {
        throw new BadRequestException('One or more added inventory items were not found.');
      }
      // Same department gate as the creator's addItems — a reviewer adding a
      // line must not be able to pull another department's private stock in.
      const owner = await tx.bomList.findUnique({ where: { id: listId }, select: { departmentId: true } });
      if (!owner) throw new NotFoundException('BOM list not found');
      await this.assertItemsVisibleToDepartment(owner.departmentId, inv);
      const nameById = new Map(inv.map((i: { id: string; name: string }) => [i.id, i.name]));
      for (const line of newItems) {
        await tx.bomListItem.upsert({
          where: { bomListId_inventoryItemId: { bomListId: listId, inventoryItemId: line.inventoryItemId } },
          create: {
            bomListId: listId,
            inventoryItemId: line.inventoryItemId,
            qty: line.qty,
            ...(line.nature !== undefined ? { nature: line.nature } : {}),
            ...(line.durationValue !== undefined ? { durationValue: line.durationValue } : {}),
            ...(line.durationUnit !== undefined ? { durationUnit: line.durationUnit } : {}),
            notes: line.notes,
            purpose: line.purpose,
            estimatedUnitAmount: line.estimatedUnitAmount,
            ...(line.currency !== undefined ? { currency: this.normalizeCurrency(line.currency) } : {}),
            url: line.url?.trim() || null,
          },
          update: { qty: { increment: line.qty }, reviewStatus: BomLineReviewStatus.PENDING, reviewNote: null },
        });
        lines.push(`added ${nameById.get(line.inventoryItemId) ?? 'item'} ×${line.qty}`);
      }
    }

    // Newly-added custom (off-catalog) items.
    for (const c of newCustomItems) {
      await tx.bomListCustomItem.create({
        data: {
          bomListId: listId,
          name: c.name,
          qty: c.qty,
          unit: c.unit,
          estimatedUnitAmount: c.estimatedUnitAmount,
          ...(c.currency !== undefined ? { currency: this.normalizeCurrency(c.currency) } : {}),
          category: c.category,
          description: c.description,
          partNumber: c.partNumber,
          url: c.url?.trim() || null,
          purpose: c.purpose,
        },
      });
      lines.push(`added ${c.name} ×${c.qty} (custom)`);
    }

    if (lines.length) {
      await this.writeAudit(tx, listId, 'ITEMS_EDITED', actorId, `Reviewer edits: ${lines.join('; ')}`, { reviewerEdits: lines });

      // Re-snapshot the BOM's own totals. The submit-time snapshot was taken
      // from the ORIGINAL quantities, so after a reviewer changes a qty (or
      // adds a line) the BOM header kept displaying the pre-edit figure while
      // the spawned indent/requests correctly used the edited one — e.g. a
      // 12→7 edit left the BOM reading 6000 against an indent of 3500.
      // procurementSubtotal also feeds the CEO threshold, so a stale value
      // there is a correctness issue, not just a cosmetic one.
      const edited = await tx.bomList.findUnique({
        where: { id: listId },
        select: {
          items: { select: { qty: true, estimatedUnitAmount: true, currency: true, inventoryItem: { select: { stock: true } } } },
          customItems: { select: { qty: true, estimatedUnitAmount: true, currency: true } },
        },
      });
      if (edited) {
        const totals = this.computeTotals(edited.items as any, edited.customItems as any);
        await tx.bomList.update({
          where: { id: listId },
          data: {
            estimatedGrandTotal: totals.estimatedGrandTotal,
            procurementSubtotal: totals.procurementSubtotal,
          },
        });
      }
    }
    return { lines };
  }

  async approve(currentUser: AuthenticatedUser, id: string, notes?: string, reviewerEdits?: ReviewerEditsDto) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: {
        id: true, serialNo: true, name: true, status: true, createdById: true, departmentId: true,
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanApprove(currentUser, list);
    if (list.status !== BomListStatus.SUBMITTED) {
      throw new BadRequestException(
        `${list.serialNo} is ${list.status}, not SUBMITTED — approval is no longer applicable.`,
      );
    }

    const now = new Date();
    let reviewerEditLines: string[] = [];
    const routedInfo = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.SUBMITTED },
        data: {
          status: BomListStatus.MANAGER_APPROVED,
          managerApprovedById: currentUser.id,
          managerApprovedAt: now,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(`${list.serialNo} was just acted on by someone else.`);
      }
      await this.writeAudit(tx, id, 'MANAGER_APPROVED', currentUser.id, notes);
      // Apply the reviewer's in-slip edits BEFORE routing so the spawned
      // requests/indent carry the manager's adjusted quantities + added lines.
      reviewerEditLines = (await this.applyReviewerEdits(tx, id, reviewerEdits, currentUser.id)).lines;
      // Single approval IS the final approval — route in the same tx
      // (writes the ROUTED audit + spawns the downstream artefacts).
      return this.routeBom(tx, id, currentUser);
    });

    // Post-tx fan-out: creator + managers + dept admins + super-admins +
    // inventory all learn the BOM is approved + routed.
    // If the manager adjusted the BOM before approving, the creator's notice
    // says EXACTLY what changed — folded into the approval notice rather than
    // sent as a second one for the same decision.
    const creatorChanges = reviewerEditLines.length
      ? reviewerEditLines.slice(0, 6).join('; ') + (reviewerEditLines.length > 6 ? ` +${reviewerEditLines.length - 6} more` : '')
      : undefined;
    await this.notifyRouted(list, currentUser, routedInfo, { selfRouted: false, creatorChanges });
    return this.findOne(currentUser, id);
  }

  /**
   * Reject a BOM awaiting its single approval — the WHOLE-BOM counterpart of
   * returnForRevision() (which sends the BOM back to be reworked + resubmitted).
   * This IS terminal — it closes the BOM for good. Use it for a BOM that
   * shouldn't exist at all (duplicate, mistaken submission, against policy),
   * NOT for one that needs fixing — that's what "Send back for revision" is for
   * (recoverable, versioned). The creator can open a fresh BOM if they still
   * need one. Who/when/why is stamped on the record + the timeline.
   *
   * Single approval stage: only a SUBMITTED BOM can be rejected, by the same
   * set that can approve it (creator's manager / dept admin / super-admin —
   * see assertCanApprove). Once ROUTED, rejection is no longer a BOM-level
   * concern — the downstream ComponentRequests/Indent own it.
   *
   * No child teardown needed: a SUBMITTED BOM hasn't spawned ComponentRequests
   * or an Indent yet (those appear only at routeBom, after final approval).
   */
  async reject(currentUser: AuthenticatedUser, id: string, reason: string) {
    const trimmedReason = (reason ?? '').trim();
    if (!trimmedReason) {
      throw new BadRequestException('A rejection reason is required.');
    }

    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: {
        id: true, serialNo: true, name: true, status: true, createdById: true, departmentId: true,
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');

    if (list.status !== BomListStatus.SUBMITTED) {
      throw new BadRequestException(
        `Cannot reject ${list.serialNo} — it's ${list.status}. Only a SUBMITTED BOM awaiting approval can be rejected.`,
      );
    }
    await this.assertCanApprove(currentUser, list);
    const stage = 'MANAGER';

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Race-safe: only closes a still-SUBMITTED BOM. Terminal — the record is
      // stamped with who/when/why so it stays auditable after the fact.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.SUBMITTED },
        data: {
          status: BomListStatus.REJECTED,
          rejectedById: currentUser.id,
          rejectedAt: now,
          rejectionReason: trimmedReason,
          rejectionStage: stage,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(`${list.serialNo} was just acted on by someone else.`);
      }
      await this.writeAudit(tx, id, 'REJECTED', currentUser.id, trimmedReason, { stage, reason: trimmedReason });
    });

    // Notify the creator the BOM was closed (terminal) with the reason.
    if (list.createdById !== currentUser.id) {
      try {
        await this.notifications.createNotification({
          userId: list.createdById,
          type: 'WARNING',
          title: `BOM not approved — ${list.serialNo}`,
          message: `${currentUser.name} turned down ${list.serialNo}: ${trimmedReason}. This BOM is now closed — start a fresh one if you still need it.`,
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        });
      } catch (err) {
        console.error(`[BomLists.reject] notify creator failed for ${list.serialNo}:`, err);
      }
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Per-line review — approve or reject a ticked subset of a SUBMITTED BOM's
   * lines (catalog `items` and/or `customItems`) in one shot. Unlike reject()
   * (which terminally closes the whole BOM) this is granular: the BOM STAYS SUBMITTED so
   * the reviewer can keep working through it, and the final /approve/manager
   * is what routes. routeBom() skips any line left REJECTED here.
   *
   * REJECT requires a reason — it's copied onto every line in the batch
   * (reviewNote) and the creator is notified with the count + reason so they
   * know what to revise. APPROVE clears any prior reviewNote.
   *
   * Authorisation mirrors approve/reject (creator's manager / dept admin /
   * super-admin — assertCanApprove). The ids are scoped to this BOM in the
   * updateMany where-clause, so a stray id from another BOM is a no-op (and
   * an all-foreign selection surfaces a 400 rather than a false success).
   */
  async reviewLines(currentUser: AuthenticatedUser, id: string, dto: ReviewBomLinesDto) {
    const itemIds = [...new Set(dto.itemIds ?? [])];
    const customItemIds = [...new Set(dto.customItemIds ?? [])];
    if (itemIds.length + customItemIds.length === 0) {
      throw new BadRequestException('Select at least one line to review.');
    }

    const reject = dto.decision === 'REJECT';
    const reason = (dto.reason ?? '').trim();
    if (reject && !reason) {
      throw new BadRequestException('A rejection reason is required.');
    }

    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: { id: true, serialNo: true, name: true, status: true, createdById: true, departmentId: true },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanApprove(currentUser, list);
    if (list.status !== BomListStatus.SUBMITTED) {
      throw new BadRequestException(
        `Cannot review lines on ${list.serialNo} — it's ${list.status}. Only a SUBMITTED BOM awaiting approval can be reviewed line by line.`,
      );
    }

    const reviewStatus = reject ? BomLineReviewStatus.REJECTED : BomLineReviewStatus.APPROVED;
    // Clear the note on approve so a previously-rejected line that's now
    // approved doesn't keep showing a stale reason.
    const reviewNote = reject ? reason : null;

    const affected = await this.prisma.$transaction(async (tx) => {
      // Re-check SUBMITTED under the BOM's row lock. The check above runs
      // outside the transaction, so a review racing an approve could stamp
      // verdicts onto a BOM that had already routed — verdicts that then
      // described lines nobody was reviewing any more. Touching the row takes
      // the same lock approve()'s claim takes, so the two now queue.
      const stillReviewable = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.SUBMITTED },
        data: { updatedAt: new Date() },
      });
      if (stillReviewable.count !== 1) {
        throw new ConflictException(`${list.serialNo} was just acted on by someone else. Refresh and try again.`);
      }
      let items = 0;
      let custom = 0;
      if (itemIds.length) {
        const r = await tx.bomListItem.updateMany({
          where: { id: { in: itemIds }, bomListId: id },
          data: { reviewStatus, reviewNote },
        });
        items = r.count;
      }
      if (customItemIds.length) {
        const r = await tx.bomListCustomItem.updateMany({
          where: { id: { in: customItemIds }, bomListId: id },
          data: { reviewStatus, reviewNote },
        });
        custom = r.count;
      }
      const total = items + custom;
      if (total === 0) {
        // None of the ids belonged to this BOM — surface it instead of a
        // silent success the UI would read as "done".
        throw new BadRequestException('None of the selected lines belong to this BOM.');
      }
      await this.writeAudit(
        tx, id, reject ? 'LINES_REJECTED' : 'LINES_APPROVED', currentUser.id,
        reject ? reason : undefined,
        { itemIds, customItemIds, count: total, reason: reject ? reason : undefined },
      );
      return total;
    });

    // On reject, ping the creator so they can revise without waiting for the
    // whole-BOM verdict. (Approvals don't notify — the creator only needs to
    // hear about lines that need their attention.)
    if (reject && list.createdById !== currentUser.id) {
      try {
        await this.notifications.createNotification({
          userId: list.createdById,
          type: NotificationType.WARNING,
          title: `Items need revision — ${list.serialNo}`,
          message: `${currentUser.name} asked for changes to ${affected} item${affected === 1 ? '' : 's'} on ${list.serialNo}: ${reason}`,
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        });
      } catch (err) {
        console.error(`[BomLists.reviewLines] notify creator failed for ${list.serialNo}:`, err);
      }
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Manager-initiated "send this BOM back to the creator to revise the
   * rejected items" — the fork opposite approve().
   *
   * After the reviewer has rejected one or more lines (reviewLines), they
   * decide the BOM's fate:
   *   (a) PROCEED — approve() routes every surviving line; any spawned indent
   *       then runs its OWN admin (Tech) approval + CEO-above-₹20k cycle; OR
   *   (b) GO BACK — this method: the BOM drops to DRAFT so the creator can fix
   *       the flagged lines and resubmit for a fresh review. Nothing routes.
   *
   * Unlike recall() (creator-initiated, wipes every verdict for a clean slate)
   * this PRESERVES the per-line verdicts: the editor surfaces each REJECTED
   * line with its reason so the creator sees exactly what to fix. The
   * stale-verdict hazard recall() guards against is instead handled at the
   * edit site — updateItem / updateCustomItem reset a line to PENDING the
   * moment it's touched, so a fixed line re-enters review rather than staying
   * skipped at routeBom().
   *
   * Requires ≥1 rejected line (else there's nothing to revise — approve to
   * proceed, or reject() to terminally close the whole BOM). Authorised set mirrors
   * approve/reject (assertCanApprove: creator's manager / dept admin / super).
   */
  async returnForRevision(currentUser: AuthenticatedUser, id: string, note?: string, reviewerEdits?: ReviewerEditsDto) {
    const trimmedNote = (note ?? '').trim();
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: {
        id: true, serialNo: true, name: true, status: true, version: true,
        createdById: true, departmentId: true,
        items: {
          where: { reviewStatus: BomLineReviewStatus.REJECTED },
          select: { reviewNote: true, inventoryItem: { select: { name: true } } },
        },
        customItems: {
          where: { reviewStatus: BomLineReviewStatus.REJECTED },
          select: { name: true, reviewNote: true },
        },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanApprove(currentUser, list);
    if (list.status !== BomListStatus.SUBMITTED) {
      throw new BadRequestException(
        `Cannot send ${list.serialNo} back for revision — it's ${list.status}. Only a SUBMITTED BOM awaiting approval can be returned.`,
      );
    }

    const rejectedLines = [
      ...list.items.map((i) => ({ name: i.inventoryItem?.name ?? 'item', reason: i.reviewNote })),
      ...list.customItems.map((c) => ({ name: c.name, reason: c.reviewNote })),
    ];
    const hasEdits = !!(reviewerEdits && (
      reviewerEdits.qtyUpdates?.length || reviewerEdits.customQtyUpdates?.length ||
      reviewerEdits.newItems?.length || reviewerEdits.newCustomItems?.length
    ));
    // Send-back is no longer gated behind a rejected line — the reviewer can
    // bounce it with just a note, or with qty/added-item changes for the
    // requester to review. But SOMETHING must be there to act on, else the
    // bounce is a silent no-op the creator can't make sense of.
    if (rejectedLines.length === 0 && !trimmedNote && !hasEdits) {
      throw new BadRequestException(
        `Add a note, reject a line, or make a change before sending ${list.serialNo} back — otherwise there's nothing for the requester to act on. To proceed instead, Approve it; to close it, Reject it.`,
      );
    }

    let reviewerEditLines: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      // Race-safe: only flips a still-SUBMITTED BOM. Verdicts are deliberately
      // KEPT (the editor shows the creator what to fix); submittedAt clears so
      // the resubmit re-stamps it and re-enters the approval queue fresh. Every
      // bounce back to the creator bumps the version (v1 → v2 → …) so the badge
      // + timeline track each round-trip.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.SUBMITTED },
        data: { status: BomListStatus.DRAFT, submittedAt: null, version: { increment: 1 } },
      });
      if (claim.count !== 1) {
        throw new ConflictException(`${list.serialNo} was just acted on by someone else.`);
      }
      // Seal the outgoing version (the SUBMITTED v${list.version}) — verdicts
      // are kept on the lines here, so the snapshot records the exact
      // rejected-line state the approver bounced.
      await this.captureVersionSnapshot(
        tx,
        id,
        list.version,
        `Sent back for revision — v${list.version} sealed before reopening as v${list.version + 1}.`,
        currentUser.id,
      );
      // Apply the reviewer's edits to the reopened version AFTER the outgoing
      // version is sealed, so the snapshot records the exact submitted state
      // and the edits land on the v+1 the creator now works on.
      reviewerEditLines = (await this.applyReviewerEdits(tx, id, reviewerEdits, currentUser.id)).lines;
      await this.writeAudit(
        tx, id, 'RETURNED_FOR_REVISION', currentUser.id, trimmedNote || undefined,
        { rejectedCount: rejectedLines.length, rejected: rejectedLines, reviewerEdits: reviewerEditLines },
      );
    });

    // Tell the creator the BOM is back in their court — naming any rejected
    // items to fix AND any changes the manager already applied, so the round
    // trip is fully transparent.
    if (list.createdById !== currentUser.id) {
      try {
        const parts: string[] = [];
        if (rejectedLines.length) {
          const names = rejectedLines.map((l) => l.name).slice(0, 5).join(', ');
          const more = rejectedLines.length > 5 ? ` +${rejectedLines.length - 5} more` : '';
          parts.push(`Update the flagged item${rejectedLines.length === 1 ? '' : 's'} (${names}${more})`);
        }
        if (reviewerEditLines.length) {
          const summary = reviewerEditLines.slice(0, 5).join('; ');
          const more = reviewerEditLines.length > 5 ? ` +${reviewerEditLines.length - 5} more` : '';
          parts.push(`Changes already applied — ${summary}${more}`);
        }
        const body = parts.length ? `${parts.join('. ')}. Then submit it again for approval.` : 'Review and submit it again for approval.';
        await this.notifications.createNotification({
          userId: list.createdById,
          type: NotificationType.WARNING,
          title: `Sent back for revision — ${list.serialNo}`,
          message:
            `${currentUser.name} sent ${list.serialNo} back for changes. ${body}` +
            (trimmedNote ? ` Note: ${trimmedNote}` : ''),
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        });
      } catch (err) {
        console.error(`[BomLists.returnForRevision] notify creator failed for ${list.serialNo}:`, err);
      }
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Indent-layer "send the whole BOM back to the requester" — the GO-BACK fork
   * of the spawned indent's per-line review (IndentApprovalService.reviewLines).
   *
   * After the indent approver (dept admin / CEO) has rejected one or more of the
   * spawned indent's lines in the BOM slip, they choose the indent's fate:
   *   (a) APPROVE & ADVANCE — techApprove/ceoApprove drop the rejected lines and
   *       the survivors proceed to procurement; OR
   *   (b) SEND BACK — this method: the ENTIRE BOM bounces to the requester as a
   *       new version (v+1). The pending indent is torn down (and any in-stock
   *       ComponentRequests reversed), exactly like revise(), but UNLIKE revise()
   *       the BOM does NOT inherit its prior approval — it drops to DRAFT with the
   *       manager sign-off cleared, so the requester re-specs the flagged lines
   *       and the resubmit re-enters the FULL approval cycle from scratch.
   *
   * This is the indent-side mirror of returnForRevision() (which bounces a BOM
   * off its OWN per-line review). Both preserve the audit trail on the BOM
   * timeline; here we name the rejected INDENT lines + their reasons so the
   * requester sees exactly what the buyer/approver flagged.
   *
   * Requires ≥1 rejected indent line (else there's nothing to send back — the
   * approver should APPROVE to advance, or reject the indent outright). Window +
   * authorisation mirror revise()'s teardown: ROUTED + isRevisable (indent still
   * pre-quote), and assertCanApprove (the approver, never the creator).
   */
  async returnRoutedBomForRevision(currentUser: AuthenticatedUser, id: string, note?: string) {
    const trimmedNote = (note ?? '').trim();
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
          // cancellationReason / rejectionReason are what isSupersededByRevision
          // reads to filter out prior-revision debris. The READ paths select
          // them; these WRITE paths did not, so every superseded artefact
          // looked live to isRevisable() and a BOM that had already been
          // revised once could never be revised again.
        spawnedIndents: {
          where: { deletedAt: null },
          select: {
            id: true, serialNo: true, status: true, cancellationReason: true,
            items: {
              where: { reviewStatus: BomLineReviewStatus.REJECTED },
              select: { name: true, reviewNote: true },
            },
          },
        },
        spawnedRequests: {
          where: { deletedAt: null },
          select: { id: true, status: true, rejectionReason: true },
        },
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanApprove(currentUser, list);

    // Window gate — same shape as revise(), with mode-specific messages.
    if (list.status !== BomListStatus.ROUTED) {
      throw new BadRequestException(
        `Cannot send ${list.serialNo} back — only an approved BOM with a live procurement indent can be sent back from indent review. Currently ${list.status}.`,
      );
    }
    if (!this.isRevisable(list)) {
      throw new BadRequestException(
        `Cannot send ${list.serialNo} back — the indent has moved past the initial review window (procurement has begun quoting/paying, or inventory has issued an in-stock item).`,
      );
    }

    // Scope to the LIVE indent only. A re-routed BOM also carries older
    // CANCELLED indents whose stale per-line REJECTED verdicts would otherwise
    // be counted here (passing the guard on dead data) and misfire the teardown
    // below onto an already-dead indent — leaving the live one orphaned.
    const indent = liveSpawnedIndent(list.spawnedIndents);
    const rejectedLines = (indent?.items ?? []).map((i) => ({ name: i.name, reason: i.reviewNote }));
    if (rejectedLines.length === 0) {
      throw new BadRequestException(
        `Nothing is rejected on ${list.serialNo}'s indent. Approve it to advance the lines, or reject the indent to send it back entirely.`,
      );
    }

    const fromVersion = list.version;
    const toVersion = list.version + 1;
    const requestIdsToReject = list.spawnedRequests
      .filter((r) => r.status !== RequestStatus.REJECTED)
      .map((r) => r.id);

    await this.prisma.$transaction(async (tx) => {
      // Race-safe: only flip if STILL ROUTED. UNLIKE revise(), this clears the
      // manager sign-off and the inheritance flag, so the resubmit re-enters the
      // FULL approval cycle (a USER's BOM goes back to its manager; a self-exempt
      // MANAGER/ADMIN creator re-stamps + self-routes on submit, then the fresh
      // indent re-faces indent approval). submittedAt clears so the resubmit
      // re-stamps it.
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.ROUTED },
        data: {
          status: BomListStatus.DRAFT,
          version: toVersion,
          approvalInherited: false,
          managerApprovedById: null,
          managerApprovedAt: null,
          routedAt: null,
          submittedAt: null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `Cannot send ${list.serialNo} back — its state just changed. Refresh and try again.`,
        );
      }

      // 0) Seal the outgoing version (the routed v${fromVersion}) before the
      //    teardown below, so the dropdown can replay exactly what was routed.
      await this.captureVersionSnapshot(
        tx,
        id,
        fromVersion,
        `Sent back after indent review — v${fromVersion} sealed before reopening as v${toVersion}.`,
        currentUser.id,
      );

      // 1) Lean-cancel the spawned indent (same teardown as revise()).
      if (indent) {
        const reason = `BOM ${list.serialNo} sent back for revision by ${currentUser.name} after indent line review — ${supersededByRevisionNote(toVersion)}. This indent is cancelled; a fresh indent will be raised once the revised BOM is re-approved.`;
        const cancelClaim = await tx.indent.updateMany({
          where: { id: indent.id, status: { in: [...REVISABLE_INDENT_STATUSES] } },
          data: { status: IndentStatus.CANCELLED, cancellationReason: reason },
        });
        if (cancelClaim.count !== 1) {
          throw new ConflictException(
            `Cannot send ${list.serialNo} back — indent ${indent.serialNo} just advanced past the quoting stage. Refresh and try again.`,
          );
        }
        await tx.quotation.updateMany({
          where: { indentId: indent.id, status: { in: ['DRAFT', 'SUBMITTED'] } },
          data: { status: 'SUPERSEDED' },
        });
        await tx.indentStatusLog.create({
          data: {
            indentId: indent.id,
            fromStatus: indent.status,
            toStatus: IndentStatus.CANCELLED,
            changedById: currentUser.id,
            notes: reason,
          },
        });
      }

      // 2) Reject every un-issued spawned ComponentRequest (same as revise()).
      const torn = await this.tearDownSpawnedRequests(
        tx,
        requestIdsToReject,
        `BOM ${list.serialNo} sent back for revision — request cancelled (${supersededByRevisionNote(toVersion)}).`,
        currentUser,
        `send-back ${list.serialNo}`,
      );

      // 3) Audit on the BOM timeline — names the rejected indent lines so the
      //    version history shows exactly what the approver bounced and why.
      await this.writeAudit(
        tx,
        id,
        'RETURNED_FOR_REVISION',
        currentUser.id,
        trimmedNote ||
          `Sent back to the requester after indent line review — drops to DRAFT as v${toVersion} and must be re-approved from scratch.`,
        {
          fromVersion,
          toVersion,
          cancelledIndentSerial: indent?.serialNo ?? null,
          ...torn.auditDiff,
          rejectedCount: rejectedLines.length,
          rejected: rejectedLines,
        },
      );
    });

    // Best-effort notifications outside the tx — state is already committed.
    // Only ping Procurement if the indent had actually reached their queue
    // (past PENDING) — an indent still awaiting approval was never theirs, so a
    // "cancelled" notice would be contextless noise.
    if (indent && procurementHasSeenIndent(indent.status)) {
      const procurement = await this.prisma.user.findMany({
        where: { role: 'PROCUREMENT', isActive: true, deletedAt: null },
        select: { id: true },
      });
      try {
        await this.notifications.createManyNotifications(
          procurement.map((p: { id: string }) => ({
            userId: p.id,
            type: 'WARNING' as const,
            title: `Indent cancelled — ${indent.serialNo}`,
            message: `Cancelled — ${currentUser.name} sent BOM ${list.serialNo} back for changes. A new indent follows on re-approval.`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
        );
      } catch (err) {
        console.error(`[BomLists.returnRoutedBomForRevision] notify procurement failed for ${list.serialNo}:`, err);
      }
    }
    // Creator + responsible persons: the BOM is back in their court and needs
    // a fresh approval pass. Name the rejected lines so they know what to fix.
    const names = rejectedLines.map((l) => l.name).slice(0, 5).join(', ');
    const more = rejectedLines.length > 5 ? ` +${rejectedLines.length - 5} more` : '';
    const watchers = new Set<string>(list.responsiblePersons.map((r) => r.userId));
    watchers.add(list.createdById);
    watchers.delete(currentUser.id);
    try {
      await this.notifications.createManyNotifications(
        [...watchers].map((uid) => ({
          userId: uid,
          type: NotificationType.WARNING,
          title: `Sent back for revision — ${list.serialNo}`,
          message:
            `${currentUser.name} sent it back for changes (v${toVersion}). Fix ${names}${more} and resubmit.` +
            (trimmedNote ? ` Note: ${trimmedNote}` : ''),
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        })),
      );
    } catch (err) {
      console.error(`[BomLists.returnRoutedBomForRevision] notify watchers failed for ${list.serialNo}:`, err);
    }

    return this.findOne(currentUser, id);
  }

  /**
   * Revoke a BOM's approval — the approver's "undo" for a routed BOM.
   *
   * Unlike returnRoutedBomForRevision (which bounces the BOM to the CREATOR as a
   * new version so they can fix rejected lines), revoke pulls the BOM back to
   * SUBMITTED so it re-enters the SAME approver's queue — no version bump, no
   * "fix this" hand-off. It exists because an approver may sign off in haste and
   * need to take it back while the decision is still reversible.
   *
   * Same teardown + window as returnRoutedBomForRevision: cancels the spawned
   * indent (+ supersedes draft/submitted quotes) and rejects the un-issued
   * in-stock requests, guarded by ROUTED + isRevisable (procurement hasn't begun
   * quoting, inventory hasn't issued). Per-line verdicts are LEFT intact — the
   * approver sees their prior review and can simply re-approve. assertCanApprove
   * gates the caller (the approver, never the creator). There is NO rejected-line
   * precondition: a cleanly-approved BOM can be revoked.
   */
  async revokeApproval(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
          // cancellationReason / rejectionReason are what isSupersededByRevision
          // reads to filter out prior-revision debris. The READ paths select
          // them; these WRITE paths did not, so every superseded artefact
          // looked live to isRevisable() and a BOM that had already been
          // revised once could never be revised again.
        spawnedIndents: {
          where: { deletedAt: null },
          select: { id: true, serialNo: true, status: true, cancellationReason: true },
        },
        spawnedRequests: {
          where: { deletedAt: null },
          select: { id: true, status: true, rejectionReason: true },
        },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanApprove(currentUser, list);

    if (list.status !== BomListStatus.ROUTED) {
      throw new BadRequestException(
        `Cannot revoke ${list.serialNo} — only an approved BOM can have its approval revoked. Currently ${list.status}.`,
      );
    }
    if (!this.isRevisable(list)) {
      throw new BadRequestException(
        `Cannot revoke ${list.serialNo} — procurement has begun quoting/paying or inventory has issued an in-stock item, so the approval can no longer be safely undone.`,
      );
    }

    const indent = liveSpawnedIndent(list.spawnedIndents);
    const requestIdsToReject = list.spawnedRequests
      .filter((r) => r.status !== RequestStatus.REJECTED)
      .map((r) => r.id);

    await this.prisma.$transaction(async (tx) => {
      // Race-safe: only flip if STILL ROUTED. Back to SUBMITTED (NOT DRAFT) so it
      // lands in the approver's queue, not the creator's editor. Clears the
      // sign-off + routing stamp; keeps version, submittedAt and approvalInherited
      // (nothing about the BOM changed — only the approval decision is undone).
      const claim = await tx.bomList.updateMany({
        where: { id, status: BomListStatus.ROUTED },
        data: {
          status: BomListStatus.SUBMITTED,
          managerApprovedById: null,
          managerApprovedAt: null,
          routedAt: null,
        },
      });
      if (claim.count !== 1) {
        throw new ConflictException(
          `Cannot revoke ${list.serialNo} — its state just changed. Refresh and try again.`,
        );
      }

      // Tear down the spawned indent (same lean-cancel as returnRouted / revise).
      if (indent) {
        const reason = `BOM ${list.serialNo} approval revoked by ${currentUser.name} — this indent is cancelled; a fresh indent will be raised once the BOM is re-approved.`;
        const cancelClaim = await tx.indent.updateMany({
          where: { id: indent.id, status: { in: [...REVISABLE_INDENT_STATUSES] } },
          data: { status: IndentStatus.CANCELLED, cancellationReason: reason },
        });
        if (cancelClaim.count !== 1) {
          throw new ConflictException(
            `Cannot revoke ${list.serialNo} — indent ${indent.serialNo} just advanced past the quoting stage. Refresh and try again.`,
          );
        }
        await tx.quotation.updateMany({
          where: { indentId: indent.id, status: { in: ['DRAFT', 'SUBMITTED'] } },
          data: { status: 'SUPERSEDED' },
        });
        await tx.indentStatusLog.create({
          data: {
            indentId: indent.id,
            fromStatus: indent.status,
            toStatus: IndentStatus.CANCELLED,
            changedById: currentUser.id,
            notes: reason,
          },
        });
      }

      // Reject every un-issued spawned ComponentRequest (same as returnRouted).
      const torn = await this.tearDownSpawnedRequests(
        tx,
        requestIdsToReject,
        `BOM ${list.serialNo} approval revoked — in-stock request cancelled; re-issued once the BOM is re-approved.`,
        currentUser,
        `revoke ${list.serialNo}`,
      );

      await this.writeAudit(
        tx,
        id,
        'APPROVAL_REVOKED',
        currentUser.id,
        `Approval revoked — ${list.serialNo} returns to SUBMITTED for re-review.`,
        {
          cancelledIndentSerial: indent?.serialNo ?? null,
          ...torn.auditDiff,
        },
      );
    });

    // Best-effort: tell Procurement the indent vanished — but only if it had
    // actually reached their queue (past PENDING). If it was still awaiting
    // approval they never saw it, so the "cancelled" notice is contextless noise.
    if (indent && procurementHasSeenIndent(indent.status)) {
      const procurement = await this.prisma.user.findMany({
        where: { role: 'PROCUREMENT', isActive: true, deletedAt: null },
        select: { id: true },
      });
      try {
        await this.notifications.createManyNotifications(
          procurement.map((p: { id: string }) => ({
            userId: p.id,
            type: NotificationType.WARNING,
            title: `Indent cancelled — ${indent.serialNo}`,
            message: `Cancelled — ${currentUser.name} withdrew approval on BOM ${list.serialNo}. A new indent follows on re-approval.`,
            relatedEntityId: indent.id,
            relatedEntityType: 'INDENT',
          })),
        );
      } catch (err) {
        console.error(`[BomLists.revokeApproval] notify procurement failed for ${list.serialNo}:`, err);
      }
    }

    // The creator, and Inventory if items were waiting to be handed out. The
    // creator had been told "Your BOM is approved" and Inventory "Items to
    // issue"; a revoke used to leave both believing it.
    try {
      const rows: any[] = [];
      if (list.createdById !== currentUser.id) {
        rows.push({
          userId: list.createdById,
          type: NotificationType.WARNING,
          title: `BOM approval withdrawn — ${list.serialNo}`,
          message: `${currentUser.name} took back the approval of ${list.serialNo}. It is waiting for review again${indent ? `; indent ${indent.serialNo} was cancelled` : ''}${requestIdsToReject.length ? `, and ${requestIdsToReject.length} in-stock item${requestIdsToReject.length === 1 ? '' : 's'} will not be issued for now` : ''}.`,
          relatedEntityId: list.id,
          relatedEntityType: 'BOM_LIST',
        });
      }
      if (requestIdsToReject.length > 0) {
        const inventory = await this.prisma.user.findMany({
          where: { role: UserRole.INVENTORY, isActive: true },
          select: { id: true },
        });
        for (const u of inventory) {
          if (u.id === currentUser.id) continue;
          rows.push({
            userId: u.id,
            type: NotificationType.WARNING,
            title: `Don't issue — ${list.serialNo}`,
            message: `${list.serialNo}'s approval was withdrawn. Its ${requestIdsToReject.length} item${requestIdsToReject.length === 1 ? '' : 's'} came off the issue list.`,
            relatedEntityId: list.id,
            relatedEntityType: 'BOM_LIST',
          });
        }
      }
      if (rows.length) await this.notifications.createManyNotifications(rows);
    } catch (err) {
      console.error(`[BomLists.revokeApproval] notify creator/inventory failed for ${list.serialNo}:`, err);
    }

    return this.findOne(currentUser, id);
  }

  // ---- Internal: routing (the one place BOMs split) -----------------------

  /**
   * Spawn ComponentRequests + (optionally) one Indent for an approved BOM.
   * Called inline by approve() (and the submit() self-exempt fast-path)
   * once the single BOM approval clears — never exposed as its own endpoint.
   *
   * Partition:
   *   - qty ≤ stock                    → ComponentRequest (one per line)
   *   - qty > stock OR custom item     → bundled into ONE Indent
   *
   * The BOM's single approval covers the "should we do this" decision, so:
   *   - ComponentRequests land at APPROVED with approvedBy stamped to the
   *     BOM's approver. CategorySetting.needsApproval is overridden because
   *     the approver already reviewed the whole BOM. In-stock pulls commit
   *     no spend, so this is the end of their approval story.
   *   - The Indent is created as a NORMAL indent (PENDING, tech + CEO
   *     PENDING) and enters the standard procurement cycle on its own —
   *     procurement quotes, dept-admin tech approval, CEO above threshold,
   *     then finance/payment. The BOM approval does not pre-approve it: the
   *     BOM approval is "yes, raise this"; the indent's own gates are the
   *     spend controls. (If the BOM's creator is an approver of that
   *     department, createInTx signs it for them — raiser-approval.util.)
   *
   * Audit log: writes one ROUTED entry to the BOM's timeline with the
   * spawned IDs, so the creator + auditor can jump straight to either
   * downstream artefact.
   */
  private async routeBom(
    tx: Prisma.TransactionClient,
    bomListId: string,
    currentUser: AuthenticatedUser,
  ): Promise<{ spawnedRequests: any[]; spawnedIndent: any | null }> {
    const list = await tx.bomList.findUnique({
      where: { id: bomListId },
      include: {
        items: {
          include: {
            inventoryItem: { select: { id: true, name: true, category: true, unit: true, stock: true } },
          },
        },
        customItems: true,
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found while sending it for fulfillment.');
    const respIds = list.responsiblePersons.map(r => r.userId);

    // Re-partition using LIVE stock inside the transaction. The
    // submit-time snapshot (procurementSubtotal) was a hint for the
    // CEO-gate at approval time; the actual partition can drift between
    // submit and now (another request issued, procurement received
    // stock, etc.). We trust the now-state because that's what
    // procurement and inventory will actually see in their queues.
    // Skip any line a reviewer left REJECTED in per-line review — those
    // never spawn. PENDING lines (never individually ticked) and APPROVED
    // lines both route; the final approve treats "not rejected" as a go.
    const activeCustomItems = list.customItems.filter(
      (c) => c.reviewStatus !== BomLineReviewStatus.REJECTED,
    );
    // Per-line SPLIT: issue whatever is IN STOCK now as a ComponentRequest, and
    // procure ONLY the shortfall (qty − stock) via the indent — instead of
    // dumping the whole line into procurement the instant it's one unit short.
    // e.g. want 200, 190 on hand → request 190 + indent 10 (not indent 200,
    // which over-buys). reqQty=0 (nothing in stock) → pure indent line;
    // indentQty=0 (fully covered) → pure request. Mirrors the back-order split
    // inventory already does when issuing a normal short request.
    const requestParts: { line: (typeof list.items)[number]; reqQty: number }[] = [];
    const indentParts: { line: (typeof list.items)[number]; indentQty: number }[] = [];
    for (const line of list.items) {
      if (line.reviewStatus === BomLineReviewStatus.REJECTED) continue;
      // Live stock is already hydrated on the parent `items.inventoryItem`
      // include above — read it directly instead of re-querying per line.
      const currentStock = Math.max(0, Number(line.inventoryItem?.stock ?? 0));
      const qty = Number(line.qty);
      const reqQty = Math.min(qty, currentStock);
      const indentQty = qty - reqQty;
      if (reqQty > 0) requestParts.push({ line, reqQty });
      if (indentQty > 0) indentParts.push({ line, indentQty });
    }
    const hasIndentPath = indentParts.length > 0 || activeCustomItems.length > 0;

    // Every line was rejected → nothing to route. Block it so the BOM never
    // lands in ROUTED with zero spawned artefacts; the reviewer should reject
    // the whole BOM (or the creator revise it) instead. Thrown inside the
    // approve() transaction, so the SUBMITTED→MANAGER_APPROVED claim rolls back.
    if (requestParts.length === 0 && !hasIndentPath) {
      throw new BadRequestException(
        `Cannot approve ${list.serialNo} — every line was rejected. Reject the BOM or have the creator revise it.`,
      );
    }

    // No BOM-level CEO gate here: the spawned indent carries its own CEO
    // threshold check through the normal procurement cycle, so however the
    // partition drifts between submit and now, the indent's grandTotal is
    // what triggers (or doesn't) CEO sign-off downstream.

    // 1) Spawn one ComponentRequest per in-stock line, then force it to
    //    APPROVED (BOM-level approval bypasses CategorySetting gating).
    const spawnedRequests: any[] = [];
    const managerStamp = list.managerApprovedById
      ? { id: list.managerApprovedById, at: list.managerApprovedAt ?? new Date() }
      : { id: currentUser.id, at: new Date() };

    for (const part of requestParts) {
      const line = part.line;
      const lineNature = line.nature ?? list.nature;
      // Per-line duration override falls back to the list-level default
      // when not explicitly set on the row. Permanent lines ignore the
      // value (request flow doesn't compute a due date for permanent),
      // but we still pass it through so it round-trips correctly.
      // Defensive: treat a 0 duration the same as null (inherit list-level).
      // The DTO @Min(1) prevents new 0s, but pre-existing seed/migration
      // rows could still have it. `??` alone would propagate a 0.
      const lineDurationValue = (line.durationValue && line.durationValue > 0)
        ? line.durationValue
        : list.durationValue;
      const lineDurationUnit = line.durationUnit ?? list.durationUnit;
      const req = await this.requestsService.createInTx(
        tx,
        currentUser,
        {
          inventoryItemId: line.inventoryItemId,
          qtyRequested: part.reqQty,
          projectId: list.projectId,
          departmentId: list.departmentId,
          nature: lineNature,
          durationValue: lineDurationValue,
          durationUnit: lineDurationUnit,
          responsiblePersonIds: respIds,
        },
        // skipStockCheck: routeBom already partitioned by live stock
        // inside this tx, so re-checking adds a redundant query and
        // risks failing on micro-races we already accept.
        // createdById: attribute the spawned request to the BOM creator,
        // not the approver running this tx — otherwise it never surfaces in
        // the creator's feed or their manager's team-approvals queue.
        { bomListId: list.id, suppressManagerNotifications: true, skipStockCheck: true, createdById: list.createdById },
      );
      if (req.status === RequestStatus.PENDING) {
        await tx.componentRequest.update({
          where: { id: req.id },
          data: {
            status: RequestStatus.APPROVED,
            approvedById: managerStamp.id,
            approvedAt: managerStamp.at,
          },
        });
        await this.approvalHistory.logAction(
          tx, 'REQUEST', req.id, 'APPROVED', managerStamp.id,
          `BOM-level approval (via ${list.serialNo}).`,
        );
        req.status = RequestStatus.APPROVED;
      }
      spawnedRequests.push(req);
    }

    // 2) Bundle out-of-stock + custom into ONE indent (if any).
    let spawnedIndent: any = null;
    if (hasIndentPath) {
      const indentItems: any[] = [];
      for (const part of indentParts) {
        const line = part.line;
        indentItems.push({
          name: line.inventoryItem.name,
          category: line.inventoryItem.category,
          description: line.notes ?? undefined,
          partNumber: undefined,
          // Only the shortfall (qty − in-stock) is procured; the in-stock part
          // was already spawned as a ComponentRequest above.
          qty: part.indentQty,
          unit: line.inventoryItem.unit,
          unitAmount: line.estimatedUnitAmount ? Number(line.estimatedUnitAmount) : 0,
          // Carry the out-of-stock line's own currency onto the indent item.
          // The indent rolls mixed per-line currencies up to INR for its
          // grandTotal (and CEO-threshold check) downstream.
          currency: this.normalizeCurrency(line.currency),
          url: line.url ?? undefined,
          purpose: (line.purpose && line.purpose.trim())
            || (list.purpose && list.purpose.trim())
            || `Out of stock for BOM ${list.serialNo} — ${list.name}`,
        });
      }
      for (const cust of activeCustomItems) {
        indentItems.push({
          name: cust.name,
          category: cust.category ?? ComponentCategory.ELECTRONICS_GENERAL_ACCESSORIES,
          description: cust.description ?? undefined,
          partNumber: cust.partNumber ?? undefined,
          qty: Number(cust.qty),
          unit: cust.unit,
          unitAmount: cust.estimatedUnitAmount ? Number(cust.estimatedUnitAmount) : 0,
          // Carry the custom line's own currency onto the indent item. The
          // indent rolls mixed per-line currencies up to INR for its grandTotal
          // (and therefore its CEO-threshold check) downstream.
          currency: this.normalizeCurrency(cust.currency),
          url: cust.url ?? undefined,
          purpose: (cust.purpose && cust.purpose.trim())
            || (list.purpose && list.purpose.trim())
            || `BOM ${list.serialNo} — ${list.name}: custom procurement`,
        });
      }

      const indent = await this.indentsService.createInTx(
        tx,
        currentUser,
        {
          projectId: list.projectId ?? null,
          emergency: false,
          departmentId: list.departmentId,
          currency: 'INR',
          responsiblePersonIds: respIds,
          items: indentItems,
        },
        // createdById: same as the requests above — the indent belongs to the
        // BOM creator so it shows in their feed + their manager's teamScope
        // queue. The approver only triggered the routing.
        { bomListId: list.id, createdById: list.createdById },
      );

      // No pre-approval. The spawned indent is left exactly as createInTx
      // produced it: status=PENDING, tech/ceo gates PENDING, sitting with
      // the dept admin for tech approval. It enters the NORMAL procurement
      // cycle from here — quotes → tech approval → CEO (if grandTotal ≥
      // threshold) → finance → payment — identical to a hand-raised indent.
      // The single BOM approval governs only what happens *before*
      // procurement; it does not buy the indent any free passes downstream.
      spawnedIndent = indent;
    }

    // 3) Flip BOM status, stamp routedAt, write ROUTED audit.
    await tx.bomList.update({
      where: { id: bomListId },
      data: { status: BomListStatus.ROUTED, routedAt: new Date() },
    });
    await this.writeAudit(tx, bomListId, 'ROUTED', currentUser.id, undefined, {
      spawnedRequestIds: spawnedRequests.map(r => r.id),
      spawnedIndentId: spawnedIndent?.id ?? null,
      // Human-readable serial (IND-XXX) alongside the id so the Timeline can
      // name the indent instead of rendering an opaque UUID. Old entries only
      // have the id and degrade gracefully to "procurement indent raised".
      spawnedIndentSerial: spawnedIndent?.serialNo ?? null,
    });

    return { spawnedRequests, spawnedIndent };
  }

  /**
   * Audit timeline for a single BOM — every state transition + items edit.
   * Powers the Timeline drawer on the BOM editor / approval slip.
   *
   * Scope:
   *   - Creator can always view their own BOM's timeline.
   *   - Any reviewer at any stage can view (helps the next reviewer see
   *     prior context).
   *   - SUPER_ADMIN always.
   * (Loose scope on purpose — the timeline is the audit surface; if you
   * can see the BOM you can see its history.)
   */
  async findTimeline(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: { id: true, createdById: true, departmentId: true },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    // Loose-scope view: creator, super-admin, any stage-eligible
    // reviewer (creator's direct manager, dept admin on the BOM's
    // department). Otherwise the approval slip + timeline drawer would
    // 403 for the very reviewers that are supposed to act on the BOM.
    await this.assertCanView(currentUser, list);

    const entries = await this.prisma.bomListAuditEntry.findMany({
      where: { bomListId: id },
      include: { performedBy: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    });
    return { items: entries };
  }

  /**
   * Version list for the dropdown — one row per version from v1..current.
   *
   * The CURRENT version is always LIVE (read from items/customItems, never
   * snapshotted). Earlier versions carry a sealed snapshot IFF they were
   * superseded after the snapshot feature shipped (hasSnapshot=true → the
   * dropdown renders the frozen rows read-only). Versions superseded BEFORE
   * the feature have no snapshot but are still renderable (reconstructed=true)
   * — rebuilt best-effort from the audit log on demand. Same loose view-scope
   * as the timeline.
   */
  async findVersions(currentUser: AuthenticatedUser, id: string) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: {
        id: true,
        createdById: true,
        departmentId: true,
        version: true,
        // The LIVE version's totals come from the row itself, not from the
        // submit-time audit diff — see the isCurrent branch below.
        procurementSubtotal: true,
        estimatedGrandTotal: true,
        _count: { select: { items: true, customItems: true } },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanView(currentUser, list);

    const snapshots = await this.prisma.bomListVersionSnapshot.findMany({
      where: { bomListId: id },
      select: {
        version: true,
        reason: true,
        itemCount: true,
        procurementSubtotal: true,
        estimatedGrandTotal: true,
        createdAt: true,
        capturedBy: { select: { id: true, name: true, role: true } },
      },
      orderBy: { version: 'asc' },
    });
    const byVersion = new Map(snapshots.map((s) => [s.version, s]));

    // A PAST version with no sealed snapshot predates the feature, but it can
    // still be reconstructed best-effort from its SUBMITTED audit entry (which
    // carries that version's true counts + totals). Map version → SUBMITTED
    // entry so the dropdown shows those numbers AND marks the version
    // renderable (reconstructed) instead of a dead "timeline only" stub.
    const tagged = await this.loadTaggedAudit(id);
    const submittedByVersion = new Map<number, any>();
    for (const e of tagged) {
      if (e.action === 'SUBMITTED') submittedByVersion.set(e.version, e);
    }

    const current = list.version;
    const items: any[] = [];
    for (let v = 1; v <= current; v++) {
      const snap = byVersion.get(v);
      const isCurrent = v === current;
      const sub = submittedByVersion.get(v);
      const subDiff: any = (sub?.diff && typeof sub.diff === 'object') ? sub.diff : {};
      // Renderable-but-unsealed: a past version with no snapshot that WAS
      // submitted (so totals exist to reconstruct against).
      const reconstructed = !isCurrent && !snap && !!sub;
      // The CURRENT version is LIVE: its totals must come from the BomList row
      // (and a live count of its lines), which is what every edit recomputes
      // and what the BOM header renders. Sourcing them from the SUBMITTED
      // audit diff — as this did — froze the dropdown at submit-time figures,
      // so after a reviewer changed quantities at approval the row still read
      // e.g. 7500/7000 while the header correctly read 4500/4000. SEALED past
      // versions are untouched: a snapshot SHOULD show what was submitted then.
      const liveItemCount = list._count.items + list._count.customItems;
      items.push({
        version: v,
        isCurrent,
        // The live version is never snapshotted; only a sealed PAST version
        // can render frozen rows.
        hasSnapshot: !isCurrent && !!snap,
        // Past, unsealed, but reconstructable from the audit log.
        reconstructed,
        reason: snap?.reason ?? null,
        itemCount: isCurrent
          ? liveItemCount
          : snap?.itemCount ??
            (sub ? Number(subDiff.itemCount ?? 0) + Number(subDiff.customItemCount ?? 0) : null),
        procurementSubtotal: isCurrent
          ? list.procurementSubtotal
          : snap?.procurementSubtotal ?? (sub ? subDiff.procurementSubtotal ?? null : null),
        estimatedGrandTotal: isCurrent
          ? list.estimatedGrandTotal
          : snap?.estimatedGrandTotal ?? (sub ? subDiff.estimatedGrandTotal ?? null : null),
        capturedBy: snap?.capturedBy ?? null,
        createdAt: snap?.createdAt ?? sub?.createdAt ?? null,
      });
    }
    return { currentVersion: current, items };
  }

  /**
   * Read-only row set of ONE past version the dropdown renders. Returns the
   * sealed snapshot when one exists; for a pre-feature version with no snapshot
   * it falls back to a best-effort reconstruction from the audit log (flagged
   * `reconstructed: true`). 404s only for the live current version (read the
   * live BOM) or a version with no record to rebuild from. Same loose
   * view-scope as the timeline.
   */
  async findVersionSnapshot(
    currentUser: AuthenticatedUser,
    id: string,
    version: number,
  ) {
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      select: {
        id: true,
        createdById: true,
        departmentId: true,
        version: true,
        serialNo: true,
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    await this.assertCanView(currentUser, list);

    const snap = await this.prisma.bomListVersionSnapshot.findUnique({
      where: { bomListId_version: { bomListId: id, version } },
      include: { capturedBy: { select: { id: true, name: true, role: true } } },
    });
    if (!snap) {
      // The live current version is never snapshotted — read the live BOM.
      if (version === list.version) {
        throw new NotFoundException(
          `${list.serialNo} v${version} is the current version — view the live BOM.`,
        );
      }
      // A PAST version that predates the snapshot feature. Rather than bounce
      // to the timeline, reconstruct a best-effort slip from the audit log so
      // the dropdown can render it inline like any other version.
      const recon = await this.reconstructLegacyVersion(list, version);
      if (recon) return recon;
      throw new NotFoundException(
        `No record of ${list.serialNo} v${version} to reconstruct.`,
      );
    }
    return {
      version: snap.version,
      serialNo: list.serialNo,
      reason: snap.reason,
      rows: snap.rows,
      itemCount: snap.itemCount,
      procurementSubtotal: snap.procurementSubtotal,
      estimatedGrandTotal: snap.estimatedGrandTotal,
      capturedBy: snap.capturedBy,
      createdAt: snap.createdAt,
      // Sealed snapshots are exact; reconstructed ones (below) are best-effort.
      reconstructed: false,
    };
  }

  /**
   * Walk a BOM's audit log oldest-first, tagging every entry with the version
   * it belongs to. Mirrors the frontend timeline's version grouping exactly:
   * the counter starts at 1 and bumps on each REVISED (to its explicit
   * `toVersion`, else +1) and RETURNED_FOR_REVISION (+1), and the boundary
   * event itself belongs to the NEW version. Shared by `findVersions` (for the
   * per-version totals) and `reconstructLegacyVersion` (for verdict replay).
   */
  private async loadTaggedAudit(bomListId: string) {
    const entries = await this.prisma.bomListAuditEntry.findMany({
      where: { bomListId },
      orderBy: { createdAt: 'asc' },
      select: {
        action: true,
        diff: true,
        notes: true,
        createdAt: true,
        performedBy: { select: { id: true, name: true, role: true } },
      },
    });
    let v = 1;
    return entries.map((e) => {
      const d: any = e.diff;
      if (e.action === 'REVISED') {
        v = d && typeof d === 'object' && d.toVersion ? Number(d.toVersion) : v + 1;
      } else if (e.action === 'RETURNED_FOR_REVISION') {
        v = v + 1;
      }
      return { ...e, version: v };
    });
  }

  /**
   * Best-effort reconstruction of a PAST version that has no sealed snapshot —
   * a version superseded BEFORE the snapshot feature shipped.
   *
   * The audit log is lossy: catalog per-line qty/price was never journalled
   * (single-line edits write no audit row at all), so an exact replay is
   * impossible. This makes the most honest reconstruction we can:
   *   - Lines: the CURRENT live line set, projected into the same SlipRow shape
   *     the slip + sealed snapshots render (the closest available line-by-line
   *     view; for the common legacy case the identities are unchanged).
   *   - Verdicts: the per-line APPROVE/REJECT state AS IT STOOD at that version,
   *     replayed from the LINES_APPROVED / LINES_REJECTED audit entries up to
   *     that version (cleared at each REVISED boundary, which wipes verdicts).
   *   - Totals + counts: that version's TRUE numbers from its SUBMITTED audit
   *     entry (estimatedGrandTotal / procurementSubtotal / item+custom counts).
   *
   * Flagged `reconstructed: true` so the UI banners the accuracy caveat.
   * Returns null when the version was never submitted (no totals to anchor on);
   * the caller then 404s.
   */
  private async reconstructLegacyVersion(
    list: { id: string; serialNo: string; version: number },
    version: number,
  ) {
    const tagged = await this.loadTaggedAudit(list.id);

    // The version's SUBMITTED entry anchors its true totals + counts.
    let submittedEntry: any = null;
    for (const e of tagged) {
      if (e.action === 'SUBMITTED' && e.version === version) submittedEntry = e;
    }
    if (!submittedEntry) return null;
    const subDiff: any =
      submittedEntry.diff && typeof submittedEntry.diff === 'object' ? submittedEntry.diff : {};

    // Replay per-line verdicts up to (and including) the target version,
    // resetting at every REVISED boundary (revise() clears all verdicts). What
    // remains is the verdict each line carried at the end of `version`.
    const itemVerdict = new Map<string, { status: string; note: string | null }>();
    const customVerdict = new Map<string, { status: string; note: string | null }>();
    for (const e of tagged) {
      if (e.version > version) break; // entries are oldest-first
      if (e.action === 'REVISED') {
        itemVerdict.clear();
        customVerdict.clear();
        continue;
      }
      if (e.action === 'LINES_APPROVED' || e.action === 'LINES_REJECTED') {
        const d: any = e.diff && typeof e.diff === 'object' ? e.diff : {};
        const status = e.action === 'LINES_REJECTED' ? 'REJECTED' : 'APPROVED';
        const note = e.action === 'LINES_REJECTED' ? d.reason ?? null : null;
        for (const iid of d.itemIds ?? []) itemVerdict.set(iid, { status, note });
        for (const cid of d.customItemIds ?? []) customVerdict.set(cid, { status, note });
      }
    }

    // Project the current live line set into SlipRow shape (same logic as the
    // sealed-snapshot seal), overlaying the replayed verdicts.
    const items = await this.prisma.bomListItem.findMany({
      where: { bomListId: list.id },
      include: { inventoryItem: { select: { name: true, category: true, unit: true, stock: true } } },
      orderBy: { createdAt: 'asc' },
    });
    const customItems = await this.prisma.bomListCustomItem.findMany({
      where: { bomListId: list.id },
      orderBy: { createdAt: 'asc' },
    });

    const rows: any[] = [];
    for (const line of items) {
      const stock = Number(line.inventoryItem?.stock ?? 0);
      const qty = Number(line.qty);
      const isProcurement = qty > stock;
      const verdict = itemVerdict.get(line.id);
      rows.push({
        key: `item-${line.id}`,
        selId: null,
        selKind: null,
        name: line.inventoryItem?.name || 'Unknown',
        meta: [
          line.inventoryItem?.category ? String(line.inventoryItem.category).replace(/_/g, ' ') : null,
          `stock ${stock} ${line.inventoryItem?.unit || ''}`.trim(),
          isProcurement ? null : line.nature === 'TEMPORARY' ? 'Temporary' : 'Permanent',
        ]
          .filter(Boolean)
          .join(' · '),
        purpose: line.purpose,
        url: isProcurement ? line.url : null,
        qty,
        unit: line.inventoryItem?.unit || '',
        amount:
          isProcurement && line.estimatedUnitAmount != null && Number(line.estimatedUnitAmount) > 0
            ? qty * Number(line.estimatedUnitAmount)
            : null,
        currency: line.currency,
        reviewStatus: verdict?.status ?? 'PENDING',
        reviewNote: verdict?.note ?? null,
        dest: isProcurement ? 'PROCUREMENT' : 'INSTOCK',
      });
    }
    for (const cust of customItems) {
      const verdict = customVerdict.get(cust.id);
      rows.push({
        key: `cust-${cust.id}`,
        selId: null,
        selKind: null,
        custom: true,
        name: cust.name,
        meta: [
          cust.category ? String(cust.category).replace(/_/g, ' ') : 'No category',
          cust.partNumber ? `P/N ${cust.partNumber}` : null,
        ]
          .filter(Boolean)
          .join(' · '),
        purpose: cust.purpose,
        url: cust.url,
        qty: Number(cust.qty),
        unit: cust.unit || '',
        amount:
          cust.estimatedUnitAmount != null && Number(cust.estimatedUnitAmount) > 0
            ? Number(cust.qty) * Number(cust.estimatedUnitAmount)
            : null,
        currency: cust.currency,
        reviewStatus: verdict?.status ?? 'PENDING',
        reviewNote: verdict?.note ?? null,
        dest: 'PROCUREMENT',
      });
    }

    return {
      version,
      serialNo: list.serialNo,
      reason: null,
      rows,
      // True per-version line count from the SUBMITTED entry (may differ from
      // rows.length if lines were added/removed in later versions).
      itemCount: Number(subDiff.itemCount ?? 0) + Number(subDiff.customItemCount ?? 0),
      procurementSubtotal: subDiff.procurementSubtotal ?? null,
      estimatedGrandTotal: subDiff.estimatedGrandTotal ?? null,
      capturedBy: null,
      createdAt: submittedEntry.createdAt,
      reconstructed: true,
    };
  }

  // ---- Approval queue (single stage, role-scoped) ------------------------

  /**
   * SUBMITTED BOMs the caller can approve. BOM approval is a single stage,
   * so there's one queue: every BOM awaiting its one manager/admin sign-off.
   *
   * Reviewer scope:
   *   - SUPER_ADMIN sees all SUBMITTED BOMs (org-wide oversight).
   *   - MANAGER sees BOMs created by users they directly manage.
   *   - ADMIN sees BOMs created by users they manage OR any BOM in a
   *     department they admin (admins double as the fallback approver when
   *     the creator has no direct manager link).
   *   - Anyone else gets an empty queue.
   *
   * The list includes a lightweight items + customItems count so the queue
   * page renders a single-glance row without N round-trips; full breakdown
   * is fetched on row click via findOne.
   */
  /**
   * Build the Prisma `where` that scopes the SUBMITTED-BOM approval queue to
   * what `currentUser` may act on. Shared by `findApprovalQueue` (the list)
   * and `countApprovalQueue` (the sidebar badge) so the dot can never disagree
   * with the page. Returns `null` when the caller has no reachable BOMs — the
   * callers short-circuit to an empty list / zero count instead of querying.
   */
  /**
   * Build the role-scoping clause for approver-facing BOM lists — the
   * "which BOMs may this user see" half, independent of status. Returns:
   *   - `{}` for SUPER_ADMIN (org-wide, no extra scoping)
   *   - `{ OR: [...] }` for MANAGER / ADMIN (managed-creator + admin-dept links)
   *   - `null` when the caller has no reachable BOMs (callers short-circuit)
   * Shared by the live approval queue AND the decided-BOM history so the two
   * surfaces can never scope differently.
   */
  private async buildApprovalScope(currentUser: AuthenticatedUser): Promise<{ OR?: any[] } | null> {
    if (currentUser.role === UserRole.SUPER_ADMIN) return {};

    // BOMs created by this manager's team (reports + their department —
    // managerScopeUserWhere, the same people the approve path lets them sign
    // for), OR BOMs in depts this admin manages (when caller is ADMIN — they
    // also serve as fallback approver if the creator has no manager).
    const orConditions: any[] = [];
    if (currentUser.role === UserRole.MANAGER) {
      orConditions.push({ createdBy: await managerScopeUserWhere(this.prisma, currentUser) });
    } else {
      const managerLinks = await this.prisma.managerUser.findMany({
        where: { managerId: currentUser.id },
        select: { userId: true },
      });
      if (managerLinks.length > 0) {
        orConditions.push({ createdById: { in: managerLinks.map(l => l.userId) } });
      }
    }
    if (currentUser.role === UserRole.ADMIN) {
      const adminDepts = await this.prisma.adminDepartment.findMany({
        where: { userId: currentUser.id },
        select: { departmentId: true },
      });
      const deptIds = adminDepts.map(d => d.departmentId);
      if (deptIds.length > 0) {
        orConditions.push({ departmentId: { in: deptIds } });
      }
    }
    if (orConditions.length === 0) return null;
    return { OR: orConditions };
  }

  private async buildApprovalQueueWhere(currentUser: AuthenticatedUser): Promise<any | null> {
    const scope = await this.buildApprovalScope(currentUser);
    if (scope === null) return null;
    return { status: BomListStatus.SUBMITTED, ...scope };
  }

  /**
   * Count of SUBMITTED BOMs awaiting this user's approval — drives the
   * Approvals sidebar red dot. Same scope as `findApprovalQueue` (via the
   * shared where-builder), so the badge count exactly mirrors the rows the
   * Approvals page shows the user.
   */
  async countApprovalQueue(currentUser: AuthenticatedUser): Promise<number> {
    const where = await this.buildApprovalQueueWhere(currentUser);
    if (!where) return 0;
    return this.prisma.bomList.count({ where });
  }

  async findApprovalQueue(currentUser: AuthenticatedUser) {
    const where = await this.buildApprovalQueueWhere(currentUser);
    if (!where) return { items: [] };

    const items = await this.prisma.bomList.findMany({
      where,
      // `select` (not `include`): the approver queue card reads only
      // serial / name / status / submittedAt + creator-project-department
      // names + the line count. `responsiblePersons` and every other scalar
      // were never read here (clicking a card opens the detail modal, which
      // fetches its own `findOne`), so they're dropped.
      select: {
        id: true,
        serialNo: true,
        name: true,
        status: true,
        submittedAt: true,
        project: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true } },
        _count: { select: { items: true, customItems: true } },
      },
      orderBy: { submittedAt: 'asc' },
    });
    return { items };
  }

  /**
   * Decided-BOM history for the approver console — the audit counterpart of
   * `findApprovalQueue`. Same role-scoping (via `buildApprovalScope`), but
   * lists BOMs that have LEFT the pending queue: routed (approved, fulfilment
   * in flight), completed (every component issued — fully fulfilled), rejected
   * (terminally closed), or sitting at MANAGER_APPROVED mid-route. COMPLETED is
   * kept here because this is the approver's *decision* audit (not a delivery
   * tracker) — and a fully-issued BOM, previously stuck at ROUTED, now flips to
   * COMPLETED, so omitting it would silently drop those rows from this list.
   * The manager-lens BOM view has no separate active-ROUTED table, so ROUTED
   * stays here too (its only home outside the SUBMITTED queue).
   * Each row opens its read-only slip (which carries the full per-version
   * Timeline), so this is the "find an old/decided BOM" entry point that the
   * creator-scoped BOM Lists page can't give a non-owner approver.
   *
   * Note: a BOM bounced back for revision returns to DRAFT (a NEW version)
   * and re-enters the live queue, so it intentionally does NOT show here —
   * its prior decisions live in that BOM's Timeline once it's decided again.
   */
  async findApprovalHistory(currentUser: AuthenticatedUser, paging: { take?: number; skip?: number } = {}) {
    const scope = await this.buildApprovalScope(currentUser);
    if (scope === null) return { items: [], total: 0 };

    // Paged: a super-admin's scope is every decided BOM ever, which this used
    // to return in one response. `total` lets a caller page the rest.
    const { take, skip } = historyPage(paging.take, paging.skip);
    const where = {
      status: { in: [BomListStatus.MANAGER_APPROVED, BomListStatus.ROUTED, BomListStatus.COMPLETED, BomListStatus.REJECTED] },
      ...scope,
    };
    const [items, total] = await Promise.all([this.prisma.bomList.findMany({
      where,
      // Mirror the queue card's lean select, plus the decision metadata the
      // history row shows (version, who/when decided, rejection reason).
      select: {
        id: true,
        serialNo: true,
        name: true,
        status: true,
        version: true,
        submittedAt: true,
        managerApprovedAt: true,
        managerApprovedBy: { select: { id: true, name: true } },
        routedAt: true,
        receivedAt: true,
        rejectedAt: true,
        rejectionReason: true,
        rejectedBy: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true } },
        _count: { select: { items: true, customItems: true } },
      },
      // Most-recently-decided first. updatedAt advances on every transition,
      // so it's the most reliable "when did this BOM last change" sort key
      // across the three terminal-ish statuses.
      orderBy: { updatedAt: 'desc' },
      take,
      skip,
    }), this.prisma.bomList.count({ where })]);
    return { items, total };
  }

  /**
   * Creator-facing BOM history — the requester's OWN *settled* BOMs: COMPLETED
   * (every component issued to them — fully fulfilled) or REJECTED (dead). A
   * ROUTED BOM is still in flight and lives in the active BOM Lists table
   * (findAll), NOT here — it only crosses into history once its last component
   * is issued and BomFulfillmentService flips it to COMPLETED. The BOM Lists
   * page is server-paginated, so its in-memory rows are just the current page;
   * this gives the History button its own list of the user's settled BOMs
   * (paged by `take`/`skip`, newest first) to drill into — each row opens the
   * editor + its per-version Timeline. Same select shape as findApprovalHistory
   * so the shared history row renders identically.
   */
  async findMyHistory(currentUser: AuthenticatedUser, paging: { take?: number; skip?: number } = {}) {
    // Paged like findApprovalHistory — a long-lived requester's history grows
    // without bound.
    const { take, skip } = historyPage(paging.take, paging.skip);
    const where = {
      createdById: currentUser.id,
      status: { in: [BomListStatus.COMPLETED, BomListStatus.REJECTED] },
    };
    const [items, total] = await Promise.all([this.prisma.bomList.findMany({
      where,
      select: {
        id: true,
        serialNo: true,
        name: true,
        status: true,
        version: true,
        submittedAt: true,
        managerApprovedAt: true,
        managerApprovedBy: { select: { id: true, name: true } },
        routedAt: true,
        receivedAt: true,
        rejectedAt: true,
        rejectionReason: true,
        rejectedBy: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true } },
        _count: { select: { items: true, customItems: true } },
      },
      orderBy: { updatedAt: 'desc' },
      take,
      skip,
    }), this.prisma.bomList.count({ where })]);
    return { items, total };
  }

  // ---- BOM Batches (inventory clerk view) ---------------------------------

  /**
   * Routed BOMs the inventory clerk can act on — has at least one
   * spawned ComponentRequest still in an issuable state (APPROVED or
   * YET_TO_ISSUE). The deferred-split architecture spawns ComponentRequests
   * only when the BOM transitions to ROUTED (after approval), so
   * DRAFT / SUBMITTED BOMs have nothing for the clerk to do yet.
   */
  async findActiveBatches(currentUser: AuthenticatedUser) {
    this.assertInventoryScope(currentUser);
    const lists = await this.prisma.bomList.findMany({
      where: {
        ...batchDepartmentScope(getAdminDepartmentIds(currentUser)),
        status: BomListStatus.ROUTED,
        spawnedRequests: {
          some: { status: { in: [RequestStatus.APPROVED, RequestStatus.YET_TO_ISSUE] }, deletedAt: null },
        },
      },
      include: this.batchListInclude,
      orderBy: { routedAt: 'desc' },
    });
    return { items: lists.map(this.summarizeBatch) };
  }

  /**
   * BOMs the clerk is done with — the list reached COMPLETED, meaning every
   * spawned ComponentRequest is closed out (issued / returned / rejected) AND
   * every spawned indent is terminal (BomFulfillmentService.maybeCompleteBom
   * is the sole writer of COMPLETED). The COMPLETED status now carries the
   * "nothing left to issue" predicate the old ROUTED + NOT-{PENDING/APPROVED/
   * YET_TO_ISSUE} query used to derive, so we just filter on it directly.
   *
   * Still requires at least one spawned ComponentRequest: a BOM that went
   * entirely down the indent path (and was e.g. cancelled) can reach COMPLETED
   * with zero requests — the clerk never issued anything from it, so it belongs
   * on the indents page, not this batch history.
   */
  async findHistoryBatches(currentUser: AuthenticatedUser, paging: { take?: number; skip?: number } = {}) {
    this.assertInventoryScope(currentUser);
    // Paged: every COMPLETED BOM ever, each with its full spawned-request
    // set, used to ship in one response.
    const { take, skip } = historyPage(paging.take, paging.skip);
    const where = {
      ...batchDepartmentScope(getAdminDepartmentIds(currentUser)),
      status: BomListStatus.COMPLETED,
      spawnedRequests: { some: { deletedAt: null } },
    };
    const [lists, total] = await Promise.all([
      this.prisma.bomList.findMany({
        where,
        include: this.batchListInclude,
        orderBy: { routedAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.bomList.count({ where }),
    ]);
    return { items: lists.map(this.summarizeBatch), total };
  }

  /**
   * Full detail for the drawer: BOM + every spawned request with current
   * stock, qty issued so far, issuer (in history mode). The drawer ticks
   * lines where `status ∈ {APPROVED, YET_TO_ISSUE}` and renders the rest
   * as already-issued / returned with their timestamps.
   */
  async findBatchDetail(currentUser: AuthenticatedUser, id: string) {
    this.assertInventoryScope(currentUser);
    const list = await this.prisma.bomList.findUnique({
      where: { id },
      include: {
        project: { select: { id: true, name: true } },
        department: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true } },
        responsiblePersons: { select: { user: { select: { id: true, name: true } } } },
        spawnedRequests: {
          // Nested reads skip the soft-delete middleware: without this a line
          // the requester withdrew stayed in the batch, was pre-ticked, and
          // failed the whole atomic bulk issue with "Request not found".
          where: { deletedAt: null },
          include: {
            inventoryItem: { select: { id: true, name: true, unit: true, stock: true, category: true } },
            issuedBy: { select: { id: true, name: true } },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!list) throw new NotFoundException('BOM list not found');
    // An ADMIN only drills into batches from departments they administer —
    // the same scope the batch lists now apply.
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts !== null && !adminDepts.includes(list.departmentId)) {
      throw new ForbiddenException('This BOM belongs to a department you do not administer.');
    }
    // ROUTED = active batch (clerk still issuing); COMPLETED = history batch
    // (read-only drill-down). Both render in this drawer — the active view ticks
    // issuable lines, the history view shows everything already issued. Any
    // other status never spawned the requests this drawer needs.
    if (list.status !== BomListStatus.ROUTED && list.status !== BomListStatus.COMPLETED) {
      throw new BadRequestException(
        `Only approved or completed BOMs can be opened from this view. ${list.serialNo} is ${list.status}.`,
      );
    }
    return list;
  }

  // ---- helpers ---------------------------------------------------------

  // Shared include shape for the batch list cards. Pulled out so active/
  // history both render the same summary fields without drift.
  private batchListInclude = {
    project: { select: { id: true, name: true } },
    department: { select: { id: true, name: true } },
    createdBy: { select: { id: true, name: true } },
    spawnedRequests: {
      where: { deletedAt: null }, // withdrawn lines are not part of the batch
      select: {
        id: true,
        status: true,
        qtyRequested: true,
        qtyIssued: true,
        issuedAt: true,
        inventoryItem: { select: { stock: true } },
      },
    },
    _count: { select: { spawnedRequests: { where: { deletedAt: null } } } },
  };

  // Collapse a BOM's spawned-request set into the counts the card needs
  // (total / ready / short / issued). Doing this server-side keeps the
  // card render cheap and avoids leaking the full request shape to a
  // page that just shows summary numbers.
  private summarizeBatch = (list: any) => {
    const reqs: any[] = list.spawnedRequests || [];
    const total = reqs.length;
    let ready = 0;        // APPROVED, qty available
    let shortStock = 0;   // APPROVED, qty > stock
    let issued = 0;       // IN_USE
    let pending = 0;      // PENDING
    let queued = 0;       // YET_TO_ISSUE
    let lastIssuedAt: Date | null = null;
    for (const r of reqs) {
      const stock = Number(r.inventoryItem?.stock ?? 0);
      const remaining = Number(r.qtyRequested) - Number(r.qtyIssued ?? 0);
      if (r.status === RequestStatus.APPROVED) {
        if (remaining > stock) shortStock += 1;
        else ready += 1;
      } else if (r.status === RequestStatus.IN_USE) {
        issued += 1;
      } else if (r.status === RequestStatus.PENDING) {
        pending += 1;
      } else if (r.status === RequestStatus.YET_TO_ISSUE) {
        queued += 1;
      }
      if (r.issuedAt && (!lastIssuedAt || new Date(r.issuedAt) > lastIssuedAt)) {
        lastIssuedAt = new Date(r.issuedAt);
      }
    }
    return {
      id: list.id,
      serialNo: list.serialNo,
      name: list.name,
      status: list.status,
      project: list.project,
      department: list.department,
      createdBy: list.createdBy,
      submittedAt: list.submittedAt,
      lastIssuedAt,
      counts: { total, ready, shortStock, issued, pending, queued },
    };
  };

  // Inventory clerks see every submitted BOM (not just their own). The
  // existing assertOwnerOrAdmin would 403 them. ADMIN passes this role check
  // too, but the batch queries narrow an ADMIN to their administered
  // departments (batchDepartmentScope) — this gate alone let a one-department
  // admin read every department's batches.
  private assertInventoryScope(currentUser: AuthenticatedUser) {
    if (
      currentUser.role === UserRole.INVENTORY ||
      currentUser.role === UserRole.SUPER_ADMIN ||
      currentUser.role === UserRole.ADMIN
    ) {
      return;
    }
    throw new ForbiddenException('Only inventory clerks can access BOM batches.');
  }

  /**
   * Lists are private to creator. SUPER_ADMIN can audit anyone's list.
   * No dept-admin override in v1 — keeps the model simple.
   */
  private assertOwnerOrAdmin(currentUser: AuthenticatedUser, ownerId: string) {
    if (currentUser.id === ownerId) return;
    if (currentUser.role === UserRole.SUPER_ADMIN) return;
    throw new ForbiddenException('You do not own this BOM list.');
  }

  /**
   * Refuse inventory items the BOM's department may not draw on. The request
   * gate (requests.service assertItemRequestable) is skipped for BOM-spawned
   * requests on the grounds that "the lines were vetted when the BOM was
   * built" — but nothing here vetted them, so a BOM could carry another
   * department's private stock through approval and out of inventory. Keyed on
   * the BOM's department (not the caller's), since that is the department the
   * spawned requests are raised in.
   */
  private async assertItemsVisibleToDepartment(
    departmentId: string,
    items: { id: string; name: string; departmentId: string | null; isShared: boolean }[],
  ) {
    if (items.every((i) => i.isShared || i.departmentId === null || i.departmentId === departmentId)) return;
    const chain = expandWithAncestors([departmentId], await loadDepartmentTree(this.prisma));
    const hidden = items.filter((i) => !isItemVisibleToDepartment(i, chain));
    if (hidden.length > 0) {
      throw new ForbiddenException(
        `Not available to this BOM's department: ${hidden.map((i) => i.name).join(', ')}.`,
      );
    }
  }

  /**
   * Reject a BOM's un-issued spawned requests as part of a teardown (revise /
   * send-back / revoke). `candidateIds` comes from a read taken before the
   * transaction, so statuses are re-read here and the write itself filters on
   * the un-issued states: a request the clerk issued in the same moment used
   * to be overwritten to REJECTED while the component was with the requester.
   * Issued requests are left as they are and named in the audit row instead.
   *
   * Back-order links on the rejected requests are cleared too. The back-order
   * indents they point at are NOT cancelled here (that is the indents
   * module's job); their ids go in the audit row so they can be found.
   */
  private async tearDownSpawnedRequests(
    tx: Prisma.TransactionClient,
    candidateIds: string[],
    reason: string,
    actor: AuthenticatedUser,
    context: string,
  ): Promise<{ auditDiff: Record<string, unknown> }> {
    if (candidateIds.length === 0) return { auditDiff: { rejectedRequestIds: [] } };

    const select = { id: true, serialNo: true, status: true, backorderIndentId: true, rejectionReason: true } as const;
    const rows = await tx.componentRequest.findMany({ where: { id: { in: candidateIds } }, select });
    const { toReject, leftAlone } = partitionForTeardown(rows);

    let rejected = toReject;
    if (toReject.length > 0) {
      const res = await tx.componentRequest.updateMany({
        where: teardownRequestWhere(toReject.map((r) => r.id)),
        data: teardownRequestData(actor.id, reason, new Date()),
      });
      if (res.count !== toReject.length) {
        // One moved on between the read and the write (issued, most likely).
        // Re-read so the history log names only what this teardown rejected.
        // Keep the pre-write rows: they still carry the back-order link the
        // write just cleared.
        const after = await tx.componentRequest.findMany({
          where: { id: { in: toReject.map((r) => r.id) } },
          select,
        });
        const before = new Map(toReject.map((r) => [r.id, r]));
        rejected = [];
        for (const r of after) {
          if (r.status === RequestStatus.REJECTED && r.rejectionReason === reason) {
            rejected.push(before.get(r.id) ?? r);
          } else if (r.status !== RequestStatus.REJECTED) {
            leftAlone.push(r);
          }
        }
      }
    }

    for (const r of rejected) {
      await this.approvalHistory.logAction(tx, 'REQUEST', r.id, 'REJECTED', actor.id, reason);
    }

    const backorderIndentIds = [
      ...new Set(rejected.map((r) => r.backorderIndentId).filter((x): x is string => !!x)),
    ];
    if (leftAlone.length > 0 || backorderIndentIds.length > 0) {
      console.warn(
        `[BomLists.${context}] teardown left ${leftAlone.length} issued request(s) in place` +
          (leftAlone.length ? ` (${leftAlone.map((r) => `${r.serialNo}:${r.status}`).join(', ')})` : '') +
          (backorderIndentIds.length ? `; back-order indent(s) still open: ${backorderIndentIds.join(', ')}` : ''),
      );
    }

    return {
      auditDiff: {
        rejectedRequestIds: rejected.map((r) => r.id),
        ...(leftAlone.length
          ? { issuedRequestsLeftAlone: leftAlone.map((r) => ({ serialNo: r.serialNo, status: r.status })) }
          : {}),
        ...(backorderIndentIds.length ? { openBackorderIndentIds: backorderIndentIds } : {}),
      },
    };
  }

  /**
   * Edit-after-route window predicate. True when a ROUTED BOM can still be
   * pulled back to DRAFT for editing (see revise()). Pure + synchronous: it
   * reads only the status rollups that findOne / findAll already load, so
   * exposing `revisable` costs no extra DB round-trip.
   *
   * Open iff: status is ROUTED, every live spawned indent is still in the
   * quoting phase, and no live spawned in-stock request has been issued.
   */
  private isRevisable(list: {
    status: BomListStatus;
    spawnedIndents?: ({ status: IndentStatus; cancellationReason?: string | null })[] | null;
    spawnedRequests?: ({ status: RequestStatus; rejectionReason?: string | null })[] | null;
  }): boolean {
    if (list.status !== BomListStatus.ROUTED) return false;
    // Ignore prior-revision debris before the phase check. A re-routed BOM
    // still carries every earlier version's CANCELLED indent + REJECTED
    // requests; those belong to closed versions and must NOT gate the live one.
    // Without this the FIRST revise would lock the BOM forever: a superseded
    // CANCELLED indent isn't in REVISABLE_INDENT_STATUSES, so `.every()` over
    // the full set would return false for good after a single revise+re-route.
    // (The request lane already tolerated superseded rows via REJECTED being in
    // REVISABLE_REQUEST_STATUSES; filtering here makes both lanes explicit and
    // stops relying on that incidental membership.)
    const indentsOk = (list.spawnedIndents ?? [])
      .filter((i) => !isSupersededByRevision(i))
      .every((i) => REVISABLE_INDENT_STATUSES.has(i.status));
    const requestsOk = (list.spawnedRequests ?? [])
      .filter((r) => !isSupersededByRevision(r))
      .every((r) => REVISABLE_REQUEST_STATUSES.has(r.status));
    return indentsOk && requestsOk;
  }

  private assertDraft(status: BomListStatus, action: string) {
    if (status !== BomListStatus.DRAFT) {
      throw new BadRequestException(
        `Cannot ${action} a ${status.toLowerCase()} BOM list. Only DRAFT lists are editable.`,
      );
    }
  }

  // ---- Approval-pipeline helpers -----------------------------------------

  /**
   * Append a row to the BOM's audit timeline. Append-only — never updated,
   * never deleted (the row stays even if the user record gets removed,
   * thanks to onDelete: SetNull on performedBy).
   */
  private async writeAudit(
    tx: Prisma.TransactionClient,
    bomListId: string,
    action: string,
    performedById: string,
    notes?: string,
    diff?: any,
  ) {
    return tx.bomListAuditEntry.create({
      data: {
        bomListId,
        action,
        performedById,
        notes: notes && notes.trim() ? notes.trim() : undefined,
        diff: diff !== undefined ? diff : undefined,
      },
    });
  }

  /**
   * Seal the OUTGOING version of a BOM into a BomListVersionSnapshot.
   *
   * Called at every version boundary (revise / returnForRevision /
   * returnRoutedBomForRevision) BEFORE the version counter bumps, so the
   * snapshot captures the line set EXACTLY as it stood for the version that
   * is about to be superseded — with quantities, prices and per-line review
   * verdicts intact (the audit-log diffs are lossy and can't reconstruct
   * this). The LIVE (current) version is always read straight from
   * items/customItems; snapshots therefore cover only PAST versions, and the
   * version dropdown shows "live" for the current one + a sealed snapshot for
   * every earlier one.
   *
   * Rows are projected into the same shape the approval slip renders
   * (pre-route branch: out-of-stock catalog + custom = PROCUREMENT, in-stock
   * = INSTOCK) so the frontend snapshot viewer reuses the slip line table
   * verbatim. selId/selKind are null — a sealed version is read-only, nothing
   * to action.
   *
   * Append-only + idempotent: the @@unique([bomListId, version]) guards a
   * double-seal; a re-entrant/retried tx finds the existing row and returns
   * without throwing (a retry must never 500 the user's revise/bounce).
   */
  private async captureVersionSnapshot(
    tx: Prisma.TransactionClient,
    bomListId: string,
    version: number,
    reason: string,
    capturedById: string,
  ) {
    // Idempotent: keep the first seal of any given version.
    const existing = await tx.bomListVersionSnapshot.findUnique({
      where: { bomListId_version: { bomListId, version } },
      select: { id: true },
    });
    if (existing) return;

    const items = await tx.bomListItem.findMany({
      where: { bomListId },
      include: {
        inventoryItem: {
          select: { name: true, category: true, unit: true, stock: true },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    const customItems = await tx.bomListCustomItem.findMany({
      where: { bomListId },
      orderBy: { createdAt: 'asc' },
    });

    const rows: any[] = [];
    for (const line of items) {
      const stock = Number(line.inventoryItem?.stock ?? 0);
      const qty = Number(line.qty);
      const isProcurement = qty > stock; // out-of-stock catalog line → indent half
      rows.push({
        key: `item-${line.id}`,
        selId: null,
        selKind: null,
        name: line.inventoryItem?.name || 'Unknown',
        meta: [
          line.inventoryItem?.category
            ? String(line.inventoryItem.category).replace(/_/g, ' ')
            : null,
          `stock ${stock} ${line.inventoryItem?.unit || ''}`.trim(),
          isProcurement
            ? null
            : line.nature === 'TEMPORARY'
              ? 'Temporary'
              : 'Permanent',
        ]
          .filter(Boolean)
          .join(' · '),
        purpose: line.purpose,
        url: isProcurement ? line.url : null,
        qty,
        unit: line.inventoryItem?.unit || '',
        amount:
          isProcurement &&
          line.estimatedUnitAmount != null &&
          Number(line.estimatedUnitAmount) > 0
            ? qty * Number(line.estimatedUnitAmount)
            : null,
        currency: line.currency,
        reviewStatus: line.reviewStatus,
        reviewNote: line.reviewNote,
        dest: isProcurement ? 'PROCUREMENT' : 'INSTOCK',
      });
    }
    for (const cust of customItems) {
      rows.push({
        key: `cust-${cust.id}`,
        selId: null,
        selKind: null,
        custom: true,
        name: cust.name,
        meta: [
          cust.category ? String(cust.category).replace(/_/g, ' ') : 'No category',
          cust.partNumber ? `P/N ${cust.partNumber}` : null,
        ]
          .filter(Boolean)
          .join(' · '),
        purpose: cust.purpose,
        url: cust.url,
        qty: Number(cust.qty),
        unit: cust.unit || '',
        amount:
          cust.estimatedUnitAmount != null && Number(cust.estimatedUnitAmount) > 0
            ? Number(cust.qty) * Number(cust.estimatedUnitAmount)
            : null,
        currency: cust.currency,
        reviewStatus: cust.reviewStatus,
        reviewNote: cust.reviewNote,
        dest: 'PROCUREMENT',
      });
    }

    const totals = this.computeTotals(items, customItems);

    await tx.bomListVersionSnapshot.create({
      data: {
        bomListId,
        version,
        reason,
        capturedById,
        rows,
        itemCount: rows.length,
        procurementSubtotal: totals.procurementSubtotal,
        estimatedGrandTotal: totals.estimatedGrandTotal,
      },
    });
  }

  /**
   * Sum the price snapshots on a list's items + custom items.
   *
   *   estimatedGrandTotal — every line × estimatedUnitAmount. Includes
   *     in-stock pulls (priced at 0 if no estimate set since they don't
   *     hit procurement). Just a display value for the auditor.
   *   procurementSubtotal — ONLY lines that route to the indent (out-of-
   *     stock inventory items + every custom item). This is the number
   *     the CEO-threshold gate actually checks.
   *
   * Both are snapshotted at submit so threshold checks are O(1) scalar
   * reads. The snapshot is recomputed at any items-edit that bumps the
   * list back to DRAFT (recall flow) but never updated after SUBMITTED.
   */
  // Normalise a user-supplied currency code to the FX table's known set.
  // Unknown / blank → INR. Keeps the column always valid for toInr().
  private normalizeCurrency(code?: string | null): string {
    const c = String(code ?? '').toUpperCase().trim();
    return ALLOWED_CURRENCIES.includes(c) ? c : 'INR';
  }

  private computeTotals(
    items: Array<{ qty: any; estimatedUnitAmount: any; currency?: string | null; inventoryItem: { stock: any } }>,
    customItems: Array<{ qty: any; estimatedUnitAmount: any; currency?: string | null }>,
  ): { estimatedGrandTotal: number; procurementSubtotal: number } {
    let estimatedGrandTotal = 0;
    let procurementSubtotal = 0;
    for (const line of items) {
      const qty = Number(line.qty);
      const unit = Number(line.estimatedUnitAmount ?? 0);
      // Catalog lines default to INR but can carry a non-INR currency when the
      // requester prices an out-of-stock line in another currency — convert to
      // INR so the BOM totals stay comparable.
      const lineTotal = toInr(qty * unit, line.currency);
      estimatedGrandTotal += lineTotal;
      if (qty > Number(line.inventoryItem.stock)) {
        // Out-of-stock — heading for procurement.
        procurementSubtotal += lineTotal;
      }
    }
    for (const cust of customItems) {
      const qty = Number(cust.qty);
      const unit = Number(cust.estimatedUnitAmount ?? 0);
      // Custom lines can be quoted in any allowed currency — convert to INR so
      // the BOM totals stay comparable (and match the CEO-threshold semantics).
      const lineTotal = toInr(qty * unit, cust.currency);
      estimatedGrandTotal += lineTotal;
      procurementSubtotal += lineTotal; // every custom item goes to procurement
    }
    // Round to 2dp so we don't store noise like 1499.999999.
    return {
      estimatedGrandTotal: Math.round(estimatedGrandTotal * 100) / 100,
      procurementSubtotal: Math.round(procurementSubtotal * 100) / 100,
    };
  }

  /**
   * Collect the set of users who should be pinged when a BOM hits the
   * manager-approval queue. Identical to the per-request fallback chain:
   *   1) creator's direct ManagerUser links (preferred)
   *   2) if none, dept admins on the BOM's department (so the BOM doesn't
   *      stall when the creator has no manager assigned yet).
   *
   * The two sets are deduped and the creator themselves is filtered later
   * (a creator pinging themselves is noise).
   */
  private async collectManagerApprovers(creatorId: string, departmentId: string): Promise<Set<string>> {
    const ids = new Set<string>();
    // Every manager who covers the creator (direct link OR department tree) —
    // the same set allowed to approve. Direct links alone left department-level
    // managers never told a BOM was waiting on them.
    const managerLinks = (await managersCoveringUser(this.prisma, creatorId))
      .filter((m: string) => m !== creatorId)
      .map((managerId: string) => ({ managerId }));
    // Filter the link targets through a User lookup so SOFT-DELETED managers
    // drop out: the ManagerUser / AdminDepartment join tables aren't cleaned
    // up when a user is soft-deleted, so a dead managerId would otherwise
    // (a) generate a phantom "skipping missing user" notification and, worse,
    // (b) keep `ids` non-empty and SUPPRESS the dept-admin fallback below —
    // stranding the BOM with no live approver pinged. The user.findMany read
    // auto-injects `deletedAt: null` via the soft-delete middleware.
    if (managerLinks.length > 0) {
      const liveManagers = await this.prisma.user.findMany({
        where: { id: { in: managerLinks.map((m) => m.managerId) } },
        select: { id: true },
      });
      for (const u of liveManagers) ids.add(u.id);
    }
    if (ids.size === 0) {
      const deptAdmins = await this.prisma.adminDepartment.findMany({
        where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId },
        select: { userId: true },
      });
      if (deptAdmins.length > 0) {
        const liveAdmins = await this.prisma.user.findMany({
          where: { id: { in: deptAdmins.map((d) => d.userId) } },
          select: { id: true },
        });
        for (const u of liveAdmins) ids.add(u.id);
      }
    }
    return ids;
  }

  /**
   * Loose-scope view-gate: who can READ a BOM (open the editor, the
   * approval slip, or the timeline). Anyone who could plausibly need to
   * see it — creator, super-admin, any reviewer in the approval chain.
   *
   * The action-gate (assertCanApprove) is stricter; it's the one that
   * decides whether the caller can mutate state. View is permissive on
   * purpose so e.g. a manager opening their queue can preview the BOM, and
   * so the approval slip's post-action `findOne` doesn't 403 the very
   * reviewer that just acted.
   */
  private async assertCanView(
    currentUser: AuthenticatedUser,
    list: { id: string; createdById: string; departmentId: string },
  ) {
    if (currentUser.id === list.createdById) return;
    if (currentUser.role === UserRole.SUPER_ADMIN) return;
    // Inventory clerk: a ROUTED BOM spawns issue slips into their queue, and
    // the Issue Slips page renders a consolidated "BOM Slip" over them. They
    // fulfill the BOM, so they must be able to read it. Inventory is a global
    // (non-dept-scoped) function — same rationale as the returns flow — so this
    // is a role-level allow, not a relationship check.
    if (currentUser.role === UserRole.INVENTORY) return;
    // Dept admin on the BOM's department?
    if (currentUser.role === UserRole.ADMIN) {
      const link = await this.prisma.adminDepartment.findFirst({
        where: { userId: currentUser.id, departmentId: list.departmentId },
        select: { userId: true },
      });
      if (link) return;
    }
    // Direct manager of the creator?
    if (currentUser.role === UserRole.MANAGER || currentUser.role === UserRole.ADMIN) {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone in a
      // sub-department with no reporting line.
      const covers = await managerCoversUser(this.prisma, currentUser, list.createdById);
      if (covers) return;
    }
    // Listed as a responsible person on THIS BOM? (they get notifications for
    // it, so they should at least see the read-only view.) This used to match
    // on creator + department rather than the BOM, so being named on one BOM
    // opened every BOM that creator had raised in the department.
    const respLink = await this.prisma.bomListResponsiblePerson.findFirst({
      where: {
        bomListId: list.id,
        userId: currentUser.id,
      },
      select: { userId: true },
    });
    if (respLink) return;
    throw new ForbiddenException('You do not have access to this BOM.');
  }

  /**
   * Who can approve THIS BOM (the single approval gate):
   *   - Creator's direct manager (ManagerUser link).
   *   - Dept admin on the BOM's department.
   *   - SUPER_ADMIN (oversight/fallback authority).
   * MANAGER role alone isn't enough — they must be linked to the creator
   * OR be a dept admin on the BOM's dept (matches the per-request gate).
   *
   * Self-approval is always rejected here. An approver-level creator never
   * reaches this gate — they get the self-exempt fast-path in submit()
   * instead; this method only ever runs when someone OTHER than the creator
   * acts on a SUBMITTED BOM. Reused verbatim by reject().
   */
  private async assertCanApprove(
    currentUser: AuthenticatedUser,
    list: { createdById: string; departmentId: string; serialNo: string },
  ) {
    // Self-approval is always invalid (audit pattern). Even a super-admin
    // who created their own BOM has to ask someone else to clear it.
    if (currentUser.id === list.createdById) {
      throw new ForbiddenException(
        `You cannot approve ${list.serialNo} — you raised it. Someone else has to act.`,
      );
    }
    if (currentUser.role === UserRole.SUPER_ADMIN) return;
    // Dept admin on the BOM's dept?
    if (currentUser.role === UserRole.ADMIN) {
      const link = await this.prisma.adminDepartment.findFirst({
        where: { userId: currentUser.id, departmentId: list.departmentId },
        select: { userId: true },
      });
      if (link) return;
    }
    // Direct manager of the creator?
    if (currentUser.role === UserRole.MANAGER || currentUser.role === UserRole.ADMIN) {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone in a
      // sub-department with no reporting line.
      const covers = await managerCoversUser(this.prisma, currentUser, list.createdById);
      if (covers) return;
    }
    throw new ForbiddenException(
      `You are not authorised to approve ${list.serialNo}.`,
    );
  }

  /**
   * Fan-out after a BOM is approved + routed. One method for both paths:
   *   - approved   — someone OTHER than the creator cleared the single approval.
   *   - selfRouted — a MANAGER/ADMIN raised their own BOM (submit() fast-path),
   *     so there was no separate approval; everyone else just gets an FYI.
   *
   * Recipients (deduped; the actor is always removed):
   *   - the creator ("user") — a "your BOM is approved + routed" note, UNLESS
   *     they ARE the actor (self-routed: they just did it, so they're dropped
   *     by the actor-removal below).
   *   - the creator's managers + the BOM dept's admins + every super-admin +
   *     every inventory user — an INFO heads-up. Inventory is looped in because
   *     in-stock lines spawn ComponentRequests straight into their issue queue.
   *
   * Manager/admin link targets are filtered through a live-User lookup
   * (ManagerUser / AdminDepartment aren't cleaned on soft-delete) so a deleted
   * user doesn't get a phantom ping. The role reads (super-admin, inventory)
   * are already deletedAt-filtered by the soft-delete middleware.
   *
   * Best-effort: state is already committed, so a failed notification logs
   * rather than 500-ing the action.
   */
  private async notifyRouted(
    list: { id: string; serialNo: string; name: string; createdById: string; departmentId: string },
    actor: AuthenticatedUser,
    routedInfo: { spawnedRequests: any[]; spawnedIndent: any | null },
    opts: { selfRouted: boolean; creatorChanges?: string },
  ) {
    const reqCount = routedInfo.spawnedRequests.length;
    const indSerial = routedInfo.spawnedIndent?.serialNo;
    const parts: string[] = [];
    if (reqCount > 0) parts.push(`${reqCount} item${reqCount === 1 ? '' : 's'} sent to the inventory team to hand out`);
    // The indent is NOT ordered on BOM approval — it goes to the department admin
    // for tech approval first (then CEO if ≥ ₹20k → finance → payment). Say that,
    // rather than the old "sent to procurement to buy the rest" which implied it
    // was already being purchased. ("the rest" also broke on all-procurement BOMs
    // where there were no in-stock items to be "the rest" of.)
    // An indent raised by its own approver is approved on the spot
    // (raiser-approval.util); saying it "needs tech approval" was wrong then.
    const indentAlreadyApproved = !!routedInfo.spawnedIndent && routedInfo.spawnedIndent.status !== 'PENDING';
    if (indSerial) {
      parts.push(indentAlreadyApproved
        ? `indent ${indSerial} raised and approved — it is with Procurement`
        : `indent ${indSerial} raised — it needs tech approval before it can be ordered`);
    }
    const body = parts.join(', and ');
    const tail = body ? ` ${body.charAt(0).toUpperCase()}${body.slice(1)}.` : '';

    const recipientIds = new Set<string>();
    recipientIds.add(list.createdById);

    // Every manager covering the creator (already live-filtered).
    for (const id of await managersCoveringUser(this.prisma, list.createdById)) recipientIds.add(id);

    // Dept admins on the BOM's department (live-filtered).
    const deptAdminLinks = await this.prisma.adminDepartment.findMany({
      where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: list.departmentId },
      select: { userId: true },
    });
    if (deptAdminLinks.length > 0) {
      const liveAdmins = await this.prisma.user.findMany({
        where: { id: { in: deptAdminLinks.map((d) => d.userId) } },
        select: { id: true },
      });
      for (const u of liveAdmins) recipientIds.add(u.id);
    }

    // Super-admins always get the org-wide oversight FYI (role read is
    // soft-delete safe).
    const superAdmins = await this.prisma.user.findMany({
      where: { role: UserRole.SUPER_ADMIN },
      select: { id: true },
    });
    for (const u of superAdmins) recipientIds.add(u.id);

    // Inventory is looped in ONLY when in-stock lines actually spawned
    // issue-queue work (reqCount > 0). An all-procurement BOM gives the stores
    // team nothing to do — every line went to the indent — so pinging them is
    // pure noise (this is exactly the "why am I getting this?" case). When they
    // ARE included they get action-first copy below (their task = issue the
    // in-stock lines), not the approval/procurement FYI everyone else sees.
    const inventoryIds = new Set<string>();
    if (reqCount > 0) {
      const inventoryUsers = await this.prisma.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      for (const u of inventoryUsers) {
        recipientIds.add(u.id);
        inventoryIds.add(u.id);
      }
    }

    // The actor never gets pinged about their own action — this also drops the
    // creator on the self-routed path (creator === actor there).
    recipientIds.delete(actor.id);

    const actorLabel = actor.role === UserRole.ADMIN ? 'admin' : 'manager';
    // One batched insert for the whole fan-out (creator + managers + dept
    // admins + every super-admin + every inventory clerk) instead of an
    // existence-check + insert per recipient.
    const rows = [...recipientIds].map((userId) => {
      const isCreator = userId === list.createdById;
      let title: string;
      let message: string;
      if (isCreator && opts.creatorChanges) {
        // One notice, not two: the approval and what the approver changed.
        title = `Approved with changes — ${list.serialNo}`;
        message = `${actor.name} approved ${list.serialNo} after adjusting it — ${opts.creatorChanges}.${tail}`;
      } else if (isCreator) {
        title = `Your BOM is approved — ${list.serialNo}`;
        message = `${list.serialNo} '${list.name}' has been approved and is now moving forward.${tail}`;
      } else if (inventoryIds.has(userId)) {
        // Stores team: lead with THEIR task (issue the in-stock lines), skip the
        // approval/procurement framing they don't act on. Only reached when
        // reqCount > 0 (see recipient gate above). Clicking deep-links to BOM
        // Batches, where they hand the items out.
        const n = `${reqCount} item${reqCount === 1 ? '' : 's'}`;
        title = `Items to issue — ${list.serialNo}`;
        message = `${n} from ${list.serialNo} '${list.name}' ${reqCount === 1 ? 'is' : 'are'} ready to issue from stock. Open BOM Batches to hand ${reqCount === 1 ? 'it' : 'them'} out.`;
      } else if (opts.selfRouted) {
        title = `BOM approved — ${list.serialNo}`;
        message = `${actor.name} (${actorLabel}) raised and approved ${list.serialNo} '${list.name}'.${tail}`;
      } else {
        title = `BOM approved — ${list.serialNo}`;
        message = `${actor.name} approved ${list.serialNo} '${list.name}'.${tail}`;
      }
      return {
        userId,
        type: NotificationType.INFO,
        title,
        message,
        relatedEntityId: list.id,
        relatedEntityType: 'BOM_LIST',
      };
    });
    try {
      await this.notifications.createManyNotifications(rows);
    } catch (err) {
      console.error(`[BomLists.notifyRouted] ${list.serialNo} batch failed:`, err);
    }
  }
}

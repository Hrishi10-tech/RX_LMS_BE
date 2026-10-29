import { Injectable } from '@nestjs/common';
import {
  Prisma,
  BomListStatus,
  BomLineReviewStatus,
  RequestStatus,
  IndentStatus,
} from '@prisma/client';
import { generateSerial } from '../common/utils/serial-generator.util';
import { NotificationsService } from '../notifications/notifications.service';
import { ApprovalHistoryService } from '../approval-history/approval-history.service';
import { procuredLineLoanTerms } from './bom-workflow.util';

// A spawned ComponentRequest is still "blocking" (the clerk hasn't finished
// handing it over to the requester) while it sits in any of these states.
// Everything else — IN_USE, RETURNED, REJECTED, DISPOSED, etc. — counts as
// closed-out for BOM-completion purposes (it was either issued or terminally
// dropped). Mirrors the NOT-some filter on findHistoryBatches.
const BLOCKING_REQUEST_STATUSES = new Set<RequestStatus>([
  RequestStatus.PENDING,
  RequestStatus.APPROVED,
  RequestStatus.YET_TO_ISSUE,
]);

// The mirror of BLOCKING: a request whose component has actually been ISSUED to
// the requester — handed over (IN_USE) and everything downstream of the hand-
// over (overdue / return-requested / returned / consumed / embedded / disposed).
// "Issued" here is the inventory→user step, NOT goods-received-from-vendor: once
// a component leaves inventory for the requester it stays counted as issued even
// if it's later returned or used up. REJECTED is deliberately in neither set: a
// dead line was never issued and is never pending, so it drops out of both
// tallies (issued + pending can be < total when lines were rejected).
const ISSUED_REQUEST_STATUSES = new Set<RequestStatus>([
  RequestStatus.IN_USE,
  RequestStatus.OVERDUE,
  RequestStatus.RETURN_REQUESTED,
  RequestStatus.RETURNED,
  RequestStatus.CONSUMED,
  RequestStatus.EMBEDDED,
  RequestStatus.DISPOSED,
]);

// A spawned Indent has reached a state where it COULD be done — it has landed
// (RECEIVED) or died (CANCELLED / REJECTED). Anything earlier means procurement
// is still in flight. NB: RECEIVED alone is necessary but NOT sufficient for
// "done" — procurement's "Mark Received" sets RECEIVED before inventory shelves,
// so maybeCompleteBom additionally requires each procured line to have spawned
// its issue-request (see indentDone there).
const TERMINAL_INDENT_STATUSES = new Set<IndentStatus>([
  IndentStatus.RECEIVED,
  IndentStatus.CANCELLED,
  IndentStatus.REJECTED,
]);

// How much of a procured BOM line is reserved for the requester. `assignedToUserQty`
// is the requester's share when procurement over-ordered (the surplus lands in
// general inventory); `null` means the whole line qty is theirs.
//
// A procured line needs an issue-request (ComponentRequest) ONLY when this is
// positive. A line reserving 0 to the requester (everything to general stock)
// spawns no request — so BOM completion must not wait on one. The spawn loop and
// the completion check (indentDone) key off this SAME predicate so they can't
// disagree. They used to: `assignedToUserQty ?? qty` evaluates to 0 (not qty)
// for an explicit 0, so a 0-reserve line was skipped at spawn yet still demanded
// by indentDone's `materialisedItemIds` check — stranding the BOM in ROUTED
// forever (B6).
export const requesterIssueQty = (line: { assignedToUserQty: Prisma.Decimal | number | null; qty: Prisma.Decimal | number }): number =>
  Number(line.assignedToUserQty ?? line.qty);

// Component-level progress for a routed BOM's row summary: how many of the
// requester's components have been ISSUED (handed over) vs are still pending.
// Deliberately shares maybeCompleteBom's predicates so the two can never
// disagree — `pending === 0` here holds exactly when that check would flip the
// BOM to COMPLETED.
//
//   issued  = spawned requests that have reached the requester (see
//             ISSUED_REQUEST_STATUSES — stays counted even after return/use).
//   pending = spawned requests not yet handed over (PENDING/APPROVED/YET_TO_ISSUE)
//             + indent lines still being procured. An indent line is counted
//             only until it materialises into its own ComponentRequest (keyed
//             by sourceIndentItemId) — after that it's tallied as a request, so
//             counting it here too would double-count. Rejected / 0-to-requester
//             lines and CANCELLED/REJECTED indents contribute nothing (dead).
export const summarizeBomProgress = (
  reqs: { status: RequestStatus; sourceIndentItemId?: string | null }[],
  indents: {
    status: IndentStatus;
    items: {
      id: string;
      reviewStatus: BomLineReviewStatus;
      assignedToUserQty: Prisma.Decimal | number | null;
      qty: Prisma.Decimal | number;
    }[];
  }[],
): { issued: number; pending: number } => {
  const issued = reqs.filter((r) => ISSUED_REQUEST_STATUSES.has(r.status)).length;
  const pendingReqs = reqs.filter((r) => BLOCKING_REQUEST_STATUSES.has(r.status)).length;

  const materialisedItemIds = new Set(
    reqs.map((r) => r.sourceIndentItemId).filter((x): x is string => !!x),
  );
  let pendingIndentLines = 0;
  for (const ind of indents) {
    // A dead indent (cancelled / rejected) delivers nothing to the requester.
    if (ind.status === IndentStatus.CANCELLED || ind.status === IndentStatus.REJECTED) continue;
    for (const it of ind.items) {
      if (it.reviewStatus === BomLineReviewStatus.REJECTED) continue; // line dropped by an approver
      if (requesterIssueQty(it) <= 0) continue; // reserved entirely to general stock
      if (materialisedItemIds.has(it.id)) continue; // already counted as a request
      pendingIndentLines++;
    }
  }

  return { issued, pending: pendingReqs + pendingIndentLines };
};

/**
 * BOM fulfilment lifecycle — the "issue-to-user" closing half of the
 * deferred-split architecture.
 *
 * A BOM splits at ROUTED into in-stock ComponentRequests (issued straight from
 * inventory) and at most one procurement Indent (out-of-stock + custom lines).
 * This service handles what happens AFTER those artefacts come back:
 *
 *   1. spawnIssueRequestsForReceivedIndent — when the BOM's indent lands in
 *      inventory (fully RECEIVED), every received line becomes an APPROVED
 *      ComponentRequest bound to the BOM, so the clerk physically issues the
 *      procured component to the requester (exactly like an in-stock line). A
 *      procurement line is only "done" once it has been handed over, same as
 *      an in-stock line — that's the faithful issue-to-user step.
 *
 *   2. maybeCompleteBom — the completion check. A ROUTED BOM flips to
 *      COMPLETED the instant EVERY spawned ComponentRequest is closed out (no
 *      PENDING/APPROVED/YET_TO_ISSUE left) AND every spawned Indent is terminal
 *      (RECEIVED/CANCELLED/REJECTED). COMPLETED is the BOM's "fully fulfilled"
 *      terminal — it leaves the active lists + clerk batches and moves to the
 *      BOM history (COMPLETED + REJECTED + prior versions).
 *
 * Dependency discipline: this service touches ONLY @Global providers (Prisma,
 * Notifications, ApprovalHistory) + the generateSerial util + direct Prisma
 * writes. It must NOT depend on RequestsService / IndentsService /
 * InventoryService — those modules depend (transitively) on each other and on
 * BomLists, so importing any of them here would form a cycle. Instead the
 * trigger points (inventory receive, request issue, back-order claim, indent
 * terminal transition) inject THIS service and call into it.
 */
@Injectable()
export class BomFulfillmentService {
  constructor(
    private notifications: NotificationsService,
    private approvalHistory: ApprovalHistoryService,
  ) {}

  /**
   * The BOM's procurement indent has landed in inventory (fully received +
   * shelved, so each IndentItem.inventoryItemId is now backfilled). Spawn one
   * APPROVED, bomListId-linked ComponentRequest per received line so the clerk
   * hands the procured component to the requester through the normal issue
   * flow (→ IN_USE). These are the procurement-lane counterpart of the
   * route-time in-stock requests.
   *
   * Idempotent: each spawned request carries sourceIndentItemId, so a retried
   * receive (or any double-call) skips lines that already produced one. Only
   * acts while the BOM is still ROUTED.
   *
   * Caller must already hold the indent FOR UPDATE lock (it does — this runs
   * inside receiveFromIndent's transaction).
   */
  async spawnIssueRequestsForReceivedIndent(
    tx: Prisma.TransactionClient,
    indentId: string,
    // Kept for signature symmetry with the other fulfilment hooks; the spawned
    // requests are attributed to the BOM's approver (managerApprovedById), not
    // the clerk who triggered the receive — see approverId below.
    _performedById: string,
  ): Promise<any[]> {
    const indent = await tx.indent.findUnique({
      where: { id: indentId },
      include: {
        items: true,
        bomList: {
          include: {
            responsiblePersons: { select: { userId: true } },
            // The BOM's catalog lines, so each procured line can be issued on
            // its own nature/loan window instead of the list-level default.
            items: {
              select: {
                inventoryItemId: true,
                nature: true,
                durationValue: true,
                durationUnit: true,
                inventoryItem: { select: { name: true } },
              },
            },
          },
        },
      },
    });
    if (!indent || !indent.bomListId || !indent.bomList) return [];

    const list = indent.bomList;
    // Only spawn while the BOM is live. A revised/closed BOM shouldn't grow
    // fresh issue-requests off a late-arriving indent.
    if (list.status !== BomListStatus.ROUTED) return [];

    const respIds = list.responsiblePersons.map((r) => r.userId);
    // Attribute the approval to the BOM's original sign-off (falls back to the
    // creator only if the stamp is somehow missing — a self-approved/inherited
    // edge). The spawned request is created APPROVED: the BOM approval + the
    // indent's own downstream gates already cleared the spend; this is purely
    // the physical hand-over step.
    const approverId = list.managerApprovedById ?? list.createdById;
    const spawned: any[] = [];

    for (const line of indent.items) {
      // Defensive: rejected lines are dropped at tech review (so they
      // shouldn't survive to receive), and a line with no inventory row was
      // never shelved — nothing to issue from either way.
      if (line.reviewStatus === BomLineReviewStatus.REJECTED) continue;
      if (!line.inventoryItemId) continue;

      // Idempotency — one issue-request per indent line, ever.
      const existing = await tx.componentRequest.findFirst({
        where: { sourceIndentItemId: line.id },
        select: { id: true },
      });
      if (existing) continue;

      // Issue the requester's reserved share — assignedToUserQty when
      // procurement over-ordered (extra lands in general inventory), else the
      // full line qty (== the original BOM ask for a BOM-spawned line). A line
      // reserving 0 to the requester (all to general stock) needs no request —
      // indentDone below mirrors this exact skip so completion isn't blocked on it.
      const qty = requesterIssueQty(line);
      if (!(qty > 0)) continue;

      // The BOM line's own terms, not the list's: the list defaults to a
      // 1-day TEMPORARY loan, which put every procured component OVERDUE the
      // day after hand-over. Custom lines have no terms and issue PERMANENT.
      const terms = procuredLineLoanTerms(line, list.items, list);

      const serialNo = await generateSerial(tx, 'componentRequest', 'REQ');
      const req = await tx.componentRequest.create({
        data: {
          serialNo,
          inventoryItemId: line.inventoryItemId,
          qtyRequested: qty,
          projectId: list.projectId,
          nature: terms.nature,
          durationValue: terms.durationValue,
          durationUnit: terms.durationUnit,
          departmentId: list.departmentId,
          // Owner = the BOM creator (the requester), so it lands in their feed
          // and the clerk (a different user) can issue it without tripping the
          // self-issue guard.
          createdById: list.createdById,
          status: RequestStatus.APPROVED,
          approvedById: approverId,
          approvedAt: new Date(),
          // dueDate left null on purpose — issueRequestInTx recomputes it at
          // hand-over for TEMPORARY loans (the clock starts when picked up).
          bomListId: list.id,
          sourceIndentItemId: line.id,
          responsiblePersons: { create: respIds.map((id) => ({ userId: id })) },
        },
      });

      await this.approvalHistory.logAction(
        tx,
        'REQUEST',
        req.id,
        'APPROVED',
        approverId,
        `Auto-spawned to issue procured BOM line (${list.serialNo} ← indent ${indent.serialNo}).`,
      );
      spawned.push(req);
    }

    return spawned;
  }

  /**
   * Completion check. Flips a ROUTED BOM to COMPLETED the moment every spawned
   * artefact is closed out. Idempotent + safe to call from any trigger point
   * (issue / back-order claim / indent terminal) — it no-ops unless the BOM is
   * ROUTED and fully fulfilled. Returns true only on the transition.
   */
  async maybeCompleteBom(
    tx: Prisma.TransactionClient,
    bomListId: string | null | undefined,
    performedById: string,
  ): Promise<boolean> {
    if (!bomListId) return false;

    const list = await tx.bomList.findUnique({
      where: { id: bomListId },
      include: {
        spawnedRequests: { where: { deletedAt: null }, select: { status: true, sourceIndentItemId: true } },
        spawnedIndents: {
          where: { deletedAt: null },
          select: {
            status: true,
            items: { select: { id: true, reviewStatus: true, assignedToUserQty: true, qty: true } },
          },
        },
        responsiblePersons: { select: { userId: true } },
      },
    });
    // Only a live ROUTED BOM can complete (guards re-entry + non-routed states).
    if (!list || list.status !== BomListStatus.ROUTED) return false;

    const reqs = list.spawnedRequests;
    const indents = list.spawnedIndents;

    // A ROUTED BOM always spawned at least one artefact; bail defensively if
    // somehow neither exists (never complete an empty shell).
    if (reqs.length === 0 && indents.length === 0) return false;

    // Every spawned request must be handed over (or terminally dropped)...
    if (reqs.some((r) => BLOCKING_REQUEST_STATUSES.has(r.status))) return false;

    // ...and every spawned indent must be done. CANCELLED/REJECTED produce
    // nothing. A RECEIVED indent is only "done" once inventory has SHELVED it —
    // that shelf step (spawnIssueRequestsForReceivedIndent) is what turns each
    // procured line into an APPROVED ComponentRequest.
    //
    // Why the per-line check rather than bare RECEIVED: procurement's "Mark
    // Received" ends their cycle and flips the indent to RECEIVED *before*
    // inventory shelves, so at that instant the procured lines have no
    // issue-requests yet. Treating bare RECEIVED as "done" would let the BOM
    // COMPLETE off its in-stock lines alone — stranding the procured component
    // in inventory with no request, so it never reaches the requester. Gating
    // on "every non-rejected line has spawned its request" keeps the BOM ROUTED
    // until inventory has shelved + the clerk has issued the procured lines too.
    const materialisedItemIds = new Set(
      reqs.map((r) => r.sourceIndentItemId).filter((x): x is string => !!x),
    );
    const indentDone = (i: {
      status: IndentStatus;
      items: {
        id: string;
        reviewStatus: BomLineReviewStatus;
        assignedToUserQty: Prisma.Decimal | number | null;
        qty: Prisma.Decimal | number;
      }[];
    }) => {
      if (!TERMINAL_INDENT_STATUSES.has(i.status)) return false; // still in procurement
      if (i.status !== IndentStatus.RECEIVED) return true; // CANCELLED / REJECTED → nothing to issue
      // A line is "done" if it was rejected, has already spawned its issue-request,
      // OR reserves 0 for the requester (over-allocation kept entirely in stock) —
      // a 0-to-requester line never spawns a ComponentRequest, so requiring it to
      // appear in materialisedItemIds would strand the BOM in ROUTED forever (B6).
      return i.items.every(
        (it) =>
          it.reviewStatus === BomLineReviewStatus.REJECTED ||
          materialisedItemIds.has(it.id) ||
          requesterIssueQty(it) <= 0,
      );
    };
    if (!indents.every(indentDone)) return false;

    // Did this BOM actually DELIVER anything? A request that was ISSUED, or an
    // indent that was RECEIVED, is real fulfilment. If NOTHING was fulfilled —
    // every in-stock request dropped and every procurement indent died
    // (REJECTED / CANCELLED) — the BOM didn't "complete", it closed with nothing
    // delivered. Flagging that COMPLETED + "every item handed out" was flat wrong
    // (that's how a rejected-only BOM read as fulfilled). Such a BOM goes to
    // REJECTED instead, which is also recoverable — the creator can revise +
    // resubmit. A partially-fulfilled BOM (some issued, some lines rejected)
    // stays COMPLETED but says so honestly.
    const anyFulfilled =
      reqs.some((r) => ISSUED_REQUEST_STATUSES.has(r.status)) ||
      indents.some((i) => i.status === IndentStatus.RECEIVED);
    const someDropped =
      reqs.some((r) => r.status === RequestStatus.REJECTED) ||
      indents.some((i) => i.status === IndentStatus.REJECTED || i.status === IndentStatus.CANCELLED);

    // Race-safe claim: only the transaction that flips ROUTED→terminal proceeds
    // to write the audit row + fire the notification. Concurrent triggers lose
    // the row-lock race (count=0), so we never duplicate the log or notification.
    const claimed = await tx.bomList.updateMany({
      where: { id: bomListId, status: BomListStatus.ROUTED },
      data: anyFulfilled
        ? { status: BomListStatus.COMPLETED, receivedAt: new Date() }
        : {
            status: BomListStatus.REJECTED,
            rejectedById: performedById,
            rejectedAt: new Date(),
            rejectionStage: 'INDENT_REVIEW',
            rejectionReason:
              'Closed at indent review — all procurement line(s) were rejected or cancelled, so nothing could be fulfilled.',
          },
    });
    if (claimed.count !== 1) return false;

    // Timeline + cross-entity audit.
    await tx.bomListAuditEntry.create({
      data: {
        bomListId,
        action: anyFulfilled ? 'COMPLETED' : 'REJECTED',
        performedById,
        notes: anyFulfilled
          ? someDropped
            ? 'Available items issued to the requester; one or more line(s) were not approved. BOM cycle closed.'
            : 'All components issued to the requester — BOM cycle complete.'
          : 'Closed — nothing fulfilled (all procurement line(s) rejected/cancelled).',
      },
    });
    await this.approvalHistory.logAction(
      tx,
      'BOM_LIST',
      bomListId,
      anyFulfilled ? 'COMPLETED' : 'REJECTED',
      performedById,
      anyFulfilled
        ? 'All spawned requests issued + indents closed.'
        : 'Closed — nothing fulfilled (procurement rejected/cancelled).',
    );

    // Notify the creator (+ responsible persons) with an HONEST message for
    // what actually happened. BOM_LIST entity type so the card click-throughs
    // to the BOM.
    const recipients = new Set<string>([list.createdById]);
    for (const rp of list.responsiblePersons) recipients.add(rp.userId);
    const notif = anyFulfilled
      ? {
          type: 'INFO' as const,
          title: `BOM complete — ${list.serialNo}`,
          message: someDropped
            ? `The available items on ${list.serialNo} (${list.name}) were handed out; one or more procurement line(s) weren't approved. This BOM is now closed and has moved to your history.`
            : `Every item on ${list.serialNo} (${list.name}) has been handed out. This BOM is now complete and has moved to your history.`,
        }
      : {
          type: 'WARNING' as const,
          title: `BOM closed — ${list.serialNo}`,
          message: `${list.name} couldn't be fulfilled — procurement lines weren't approved. Revise and resubmit if still needed.`,
        };
    await this.notifications.createManyNotifications(
      [...recipients].map((userId) => ({
        userId,
        type: notif.type,
        title: notif.title,
        message: notif.message,
        relatedEntityId: list.id,
        relatedEntityType: 'BOM_LIST',
      })),
      tx,
    );

    return true;
  }
}

import { assertMayActOnLoan } from './loan-scope.util';
import { Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { Prisma, PrismaClient, RequestStatus, InventoryEventType, ItemDisposition, NotificationType, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { ApprovalHistoryService } from '../approval-history';
import { InventoryEventService } from '../inventory/inventory-event.service';
import { InventoryAllocationService } from '../inventory/inventory-allocation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ReturnRequestDto } from './dto';
import { computeStockStatus } from '../common/utils/stock-status.util';
import { managerCoversUser } from '../common/utils/manager-scope.util';

@Injectable()
export class RequestReturnService {
  private readonly logger = new Logger(RequestReturnService.name);

  constructor(
    private prisma: PrismaClient,
    private approvalHistory: ApprovalHistoryService,
    private inventoryEventService: InventoryEventService,
    private notifications: NotificationsService,
    private allocation: InventoryAllocationService,
  ) {}

  /**
   * User initiates a return request. Sets status to RETURN_REQUESTED.
   * Inventory staff must confirm via returnRequest() to complete the return.
   */
  async initiateReturn(currentUser: AuthenticatedUser, id: string, dto: { reason?: string; condition?: string }) {
    const req = await this.prisma.componentRequest.findUnique({
      where: { id },
      include: { inventoryItem: true, department: true, responsiblePersons: true },
    });

    if (!req) throw new NotFoundException('Request not found');

    // Who may hand an item back. Mirrors createExtension's guard exactly (see
    // request-extension.service.ts): a self-service role may act on a loan they
    // raised OR are a responsible person on, and elevated roles act on behalf.
    //
    // This used to be a bare `createdById !== currentUser.id`, which contradicted
    // the very list the button is rendered from: findAll's `createdByMe` bucket
    // deliberately includes rows where you are only a responsible person, so My
    // Components showed "Initiate Return" on items you are accountable for and
    // every click 400'd. 68 live RequestResponsiblePerson rows are on someone
    // other than the creator, and the two sibling actions on the same row
    // (extend / return) disagreed about who owned it.
    if (currentUser.role === UserRole.USER || currentUser.role === UserRole.LAB) {
      const isOwner = req.createdById === currentUser.id;
      const isResponsible = req.responsiblePersons.some(
        (rp: { userId: string }) => rp.userId === currentUser.id,
      );
      if (!isOwner && !isResponsible) {
        throw new ForbiddenException(
          'You can only initiate a return for a loan you raised or are responsible for.',
        );
      }
    }

    // NOTE: there is deliberately no `nature === PERMANENT` rejection here any
    // more. A permanent loan is a LONG-term one (a lab coat kept for years),
    // not an unreturnable one — it comes back when the holder's time here ends,
    // and `returnRequest` is the only path in the system that credits stock
    // back (updateDisposition writes quantityChange: 0), so refusing it meant a
    // reusable item could never re-enter inventory. Blocking it also stranded
    // 134 of the 137 rows on the Returns desk, because every IN_USE loan in
    // this data is PERMANENT. What permanent SHOULD mean is "not chased for
    // return on a schedule", which is now expressed by the `awaitingReturn`
    // filter that the Returns desk queries, not by refusing the action. The
    // status guard below still blocks the genuinely unreturnable states.
    await assertMayActOnLoan(this.prisma, currentUser, req as any, 'initiate a return');
    if (req.status !== RequestStatus.IN_USE && req.status !== RequestStatus.OVERDUE) {
      throw new BadRequestException(`Cannot initiate return for request in ${req.status} state`);
    }

    // NOTE: we deliberately don't write `dto.reason` into `dispositionNotes`
    // here. That field has a specific meaning ("notes recorded when the user
    // marked a disposition") and overloading it with a return-request reason
    // creates stale text if the return is cancelled and the row is later
    // re-dispositioned. The reason is captured in the approval-history log
    // entry below — that's the canonical audit trail for the return request.
    // `condition` IS persisted, on its own column. It used to be accepted by the
    // DTO and then thrown away — the holder picked "Working / Good Condition",
    // nothing recorded it, and the clerk on the returns desk was asked to
    // confirm the return with no idea what had been declared. It does not go
    // into `dispositionNotes` for the reason above, and it is not the same
    // field as ReturnRecord.condition (that one is the clerk's finding on
    // inspection, written at acceptance).
    const declaredCondition = dto.condition?.trim() || null;
    // Conditional claim rather than a bare update: the status guard above is
    // read-then-act, so concurrent taps on "Initiate Return" all read IN_USE
    // and all proceed. Stock is not at risk here (nothing moves until the
    // clerk accepts), but every winner writes its own RETURN_REQUESTED
    // history row AND fans a notification out to every INVENTORY user — so
    // six taps put six copies of the same return on the desk. Measured: 6
    // parallel calls produced 6 successes and 6 timeline rows, and the count
    // varied run to run (2 on some, 6 on others), which is what a race looks
    // like from the outside.
    //
    // Same claim the sibling actions in this file already use (cancelReturn,
    // returnRequest). One caller flips the row, the rest get a 409.
    const claim = await this.prisma.componentRequest.updateMany({
      where: {
        id,
        status: { in: [RequestStatus.IN_USE, RequestStatus.OVERDUE] },
      },
      data: {
        status: RequestStatus.RETURN_REQUESTED,
        returnCondition: declaredCondition,
      },
    });
    if (claim.count === 0) {
      throw new ConflictException(
        `${req.serialNo} was just acted on by someone else — refresh and try again.`,
      );
    }
    const updated = await this.prisma.componentRequest.findUnique({ where: { id } });

    await this.approvalHistory.logAction(this.prisma, 'REQUEST', id, 'RETURN_REQUESTED', currentUser.id, dto.reason);

    // Notify the inventory clerks — they own the returns desk
    // (/inventory/returns) and are the only role that can act on a return.
    // INVENTORY is a CENTRAL/global role (see globalRoles everywhere), so a
    // clerk is rarely in the borrower's own department — the old
    // `departmentId: req.departmentId` filter silently dropped the
    // notification for them (the very "no notification came through" bug).
    // Fan out to every active INVENTORY user instead, matching the app-wide
    // pattern (requests.service findAll/badge scope, bom-lists fan-out).
    // ADMIN/SUPER_ADMIN have no returns page, so they're intentionally excluded.
    try {
      const inventoryUsers = await this.prisma.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      await this.notifications.createManyNotifications(
        inventoryUsers.map((u: { id: string }) => ({
          userId: u.id,
          type: NotificationType.INFO,
          title: `Return started — ${req.serialNo}`,
          message: [
            `${currentUser.name} wants to return ${req.inventoryItem.name}.`,
            declaredCondition ? `Condition: ${declaredCondition}.` : '',
            dto.reason ? `Reason: ${dto.reason}` : '',
          ].filter(Boolean).join(' '),
          relatedEntityId: id,
          relatedEntityType: 'REQUEST',
        })),
      );
    } catch (e) {
      this.logger.warn(`Failed to send return notifications for ${id}: ${e}`);
    }

    return updated;
  }

  /**
   * Bulk wrapper around initiateReturn. BEST-EFFORT: each request is an
   * independent loan, so a single ineligible row (not the caller's, permanent,
   * already returned/terminal) is collected into `failed` instead of aborting
   * the whole batch. Loops the single-item path verbatim — every validation,
   * ownership check, approval-history entry and inventory notification fires
   * exactly as it would for a one-off return, so BOM-spawned ComponentRequests
   * (which are ordinary requests) are handled identically. Sequential awaits
   * keep notification/audit ordering predictable and avoid opening 100
   * transactions at once.
   */
  async bulkInitiateReturn(
    currentUser: AuthenticatedUser,
    ids: string[],
    dto: { reason?: string; condition?: string },
  ): Promise<{ succeeded: string[]; failed: { id: string; reason: string }[] }> {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (unique.length === 0) throw new BadRequestException('No requests selected.');
    if (unique.length > 100) throw new BadRequestException('Too many requests selected at once (max 100).');

    const succeeded: string[] = [];
    const failed: { id: string; reason: string }[] = [];
    for (const id of unique) {
      try {
        await this.initiateReturn(currentUser, id, dto);
        succeeded.push(id);
      } catch (e: any) {
        failed.push({ id, reason: e?.message || 'Failed to initiate return' });
      }
    }
    return { succeeded, failed };
  }

  /**
   * Withdraw a return request that hasn't been confirmed yet.
   *
   * RETURN_REQUESTED had no reverse transition at all. Once a borrower raised a
   * return there was no way back: the row waited for an inventory clerk
   * indefinitely, and while it sat there it was outside `status = IN_USE` so the
   * overdue sweep skipped it and `createExtension` refused it (it only accepts
   * IN_USE / OVERDUE). A mis-clicked return therefore parked an item in limbo —
   * not chased, not extendable, and not returnable by the borrower either.
   *
   * Restores IN_USE, or OVERDUE when the due date has already passed, so the
   * row lands back in the state the sweep would have put it in rather than
   * quietly losing its overdue standing.
   *
   * Open to the borrower (creator or responsible person, matching
   * initiateReturn) and to INVENTORY / SUPER_ADMIN — the clerk needs it for the
   * case where the borrower changed their mind at the desk.
   */
  async cancelReturn(currentUser: AuthenticatedUser, id: string, reason?: string) {
    const req = await this.prisma.componentRequest.findUnique({
      where: { id },
      include: { inventoryItem: { select: { name: true } }, responsiblePersons: true },
    });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== RequestStatus.RETURN_REQUESTED) {
      throw new BadRequestException(
        `${req.serialNo} is ${req.status} — only a return that hasn't been confirmed yet can be withdrawn.`,
      );
    }

    const isOwner = req.createdById === currentUser.id;
    const isResponsible = req.responsiblePersons.some(
      (rp: { userId: string }) => rp.userId === currentUser.id,
    );
    const isClerk = ([UserRole.INVENTORY, UserRole.SUPER_ADMIN] as UserRole[]).includes(currentUser.role);
    if (!isOwner && !isResponsible && !isClerk) {
      throw new ForbiddenException(
        'You can only withdraw a return for a loan you raised or are responsible for.',
      );
    }

    // OVERDUE if the due date has already passed — the same rule the sweep
    // applies — so withdrawing a return can't be used to clear an overdue flag.
    const restored =
      req.dueDate && new Date(req.dueDate).getTime() < Date.now()
        ? RequestStatus.OVERDUE
        : RequestStatus.IN_USE;

    // Conditional claim: an inventory clerk confirming the return in the same
    // instant must win, rather than both landing.
    const claim = await this.prisma.componentRequest.updateMany({
      where: { id, status: RequestStatus.RETURN_REQUESTED },
      // Clear the declared condition too — it described a return that is no
      // longer happening, and leaving it would make the next return inherit a
      // stale claim through the fallback in returnRequest().
      data: { status: restored, returnCondition: null },
    });
    if (claim.count === 0) {
      throw new ConflictException(
        `${req.serialNo} was just acted on by someone else — refresh and try again.`,
      );
    }

    await this.approvalHistory.logAction(
      this.prisma, 'REQUEST', id, 'RETURN_CANCELLED', currentUser.id,
      reason?.trim() || null,
    );

    // Tell the clerks it left their queue, and the borrower if someone else
    // withdrew it on their behalf.
    try {
      const inventoryUsers = await this.prisma.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      const targets = [...new Set([
        ...inventoryUsers.map((u: { id: string }) => u.id),
        req.createdById,
      ])].filter((uid) => uid && uid !== currentUser.id) as string[];
      if (targets.length > 0) {
        await this.notifications.createManyNotifications(
          targets.map((userId) => ({
            userId,
            type: 'INFO' as const,
            title: `Return withdrawn — ${req.serialNo}`,
            message:
              `${currentUser.name} withdrew the return request for ` +
              `${req.inventoryItem?.name || 'an item'} (${req.serialNo}). It is back on loan` +
              `${restored === RequestStatus.OVERDUE ? ' and is overdue' : ''}.` +
              (reason?.trim() ? ` Reason: ${reason.trim()}.` : ''),
            relatedEntityId: id,
            relatedEntityType: 'REQUEST',
          })),
        );
      }
    } catch (e: any) {
      this.logger.warn(`cancelReturn notification failed for ${id}: ${e?.message || e}`);
    }

    return this.prisma.componentRequest.findUnique({ where: { id } });
  }

  /**
   * Marks a request as RETURNED, adds stock back, logs history and inventory event.
   */
  async returnRequest(currentUser: AuthenticatedUser, id: string, dto: ReturnRequestDto) {
    const req = await this.prisma.componentRequest.findUnique({
        where: { id },
        include: { inventoryItem: true }
    });

    if (!req) throw new NotFoundException('Request not found');
    // No `nature === PERMANENT` rejection — see the note in initiateReturn.
    // A permanent loan is long-term, not unreturnable, and this method is the
    // only path that credits stock back.
    // Allow returns only from active loan states. Disposition states (EMBEDDED,
    // CONSUMED, DISPOSED) and already-RETURNED can't be returned again — the item
    // has either been built into a product, consumed, or already physically given back.
    const RETURNABLE_STATES: RequestStatus[] = [
      RequestStatus.IN_USE,
      RequestStatus.OVERDUE,
      RequestStatus.RETURN_REQUESTED,
    ];
    if (!RETURNABLE_STATES.includes(req.status)) {
      throw new BadRequestException(`Cannot return request in ${req.status} state`);
    }

    // Ownership / scope check (previously absent — any ADMIN/MANAGER could
    // confirm-return any dept's request, crediting stock back). USER & LAB: own
    // only. ADMIN: administered departments. MANAGER: direct reports. INVENTORY
    // & SUPER_ADMIN stay global (inventory clerks accept returns org-wide).
    if (([UserRole.USER, UserRole.LAB] as UserRole[]).includes(currentUser.role)) {
      if (req.createdById !== currentUser.id) {
        throw new ForbiddenException('You can only return your own requests.');
      }
    } else if (currentUser.role === UserRole.ADMIN) {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(req.departmentId)) {
        throw new ForbiddenException('You can only return requests in departments you administer.');
      }
    } else if (currentUser.role === UserRole.MANAGER) {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone
      // in a sub-department with no reporting line.
      const covers = await managerCoversUser(this.prisma, currentUser, req.createdById);
      if (!covers) {
        throw new ForbiddenException('You can only return requests from your own reports, or from your department and the departments under it.');
      }
    }

    // What the clerk recorded, falling back to what the holder declared when
    // they started the return. ReturnRequestDto makes `condition` required, so
    // the common path always has one — the fallback is a backstop for a
    // whitespace-only value and for any future caller that doesn't collect a
    // finding, so the holder's declaration is used rather than nothing.
    const effectiveCondition = dto.condition?.trim() || req.returnCondition || undefined;
    // 'Not Working' comes from the holder's vocabulary (My Components), the
    // RETURNED_* values from the clerk's (Returns desk). Both lists can now
    // reach this test, so it has to understand both — a defective item put back
    // into usable stock is the expensive failure here.
    const isDamaged = ['Damaged', 'RETURNED_DAMAGED', 'Not Working'].includes(effectiveCondition || '');
    const disposition = isDamaged ? ItemDisposition.RETURNED_DAMAGED : ItemDisposition.RETURNED_GOOD;

    // qtyIssued is what physically left stock and is what we return — see
    // the comment in updateDisposition for the same rationale.
    const qtyToReturn = Number(req.qtyIssued || 0);
    if (qtyToReturn <= 0) {
      throw new BadRequestException('Nothing was issued on this request — nothing to return.');
    }

    return this.prisma.$transaction(async (tx) => {
      // Conditional status guard FIRST, before any side effects (return record,
      // stock bump, counter, audit log, notification). If a concurrent
      // transaction has already moved the row out of a returnable state
      // (e.g. someone just marked it CONSUMED), this updateMany returns
      // count=0 and we throw — Postgres rolls back the whole tx so no
      // side effect leaks. Critical once 300+ users are doing returns +
      // dispositions simultaneously.
      const guardResult = await tx.componentRequest.updateMany({
        where: { id, status: { in: RETURNABLE_STATES } },
        data: {
          status: RequestStatus.RETURNED,
          returnedAt: new Date(),
          disposition,
          dispositionDate: new Date(),
          dispositionNotes: dto.notes,
        },
      });
      if (guardResult.count === 0) {
        throw new ConflictException(
          'This request was modified by another user — please refresh and try again.'
        );
      }

      // Create return record (1:1 with the request; uniqueness constraint
      // also defends against a second concurrent return attempt slipping
      // past the status guard somehow).
      await tx.returnRecord.create({
        data: {
          componentRequestId: req.id,
          returnedDate: new Date(),
          condition: effectiveCondition,
          notes: dto.notes,
        },
      });

      // Damaged returns must NOT go back into usable stock — they're
      // physically unusable. Route the qty to totalDisposed instead so
      // depreciation / audit + the loss is recorded properly. The good
      // path is unchanged: stock + totalReturned both bump.
      // (Mirrors the symmetric handling in updateDisposition for the
      // DAMAGED case in requests.service.ts.)
      // Atomic relative write. `req.inventoryItem.stock` was read at line ~81,
      // BEFORE this transaction opened — computing an absolute `newStock` from
      // it and writing it back would silently clobber any concurrent
      // issue/return/adjust that landed in between (lost update). Increment
      // in-place instead, then recompute the cached status from the TRUE
      // post-write stock value.
      const updatedItem = await tx.inventoryItem.update({
        where: { id: req.inventoryItemId },
        data: isDamaged
          // Damaged goods don't re-enter usable stock — record the loss instead.
          ? { totalDisposed: { increment: qtyToReturn } }
          : { stock: { increment: qtyToReturn }, totalReturned: { increment: qtyToReturn } },
      });
      // Give the reservation back to the project the stock was issued against,
      // so a returned part is available to that project again rather than
      // falling into the unallotted pool where another project could take it.
      // Damaged goods are deliberately excluded: they never re-entered stock,
      // so there is nothing to hand back — crediting the project would invent
      // stock that does not exist.
      // Only the part that CAME off the tag goes back on it; the rest came
      // from the unallotted pool and returns there, which needs no write.
      // Crediting the whole return to the tag would grow the reservation a
      // little every time a part was borrowed and brought back.
      let returnedToTag = 0;
      if (!isDamaged) {
        returnedToTag = Math.min(Number(qtyToReturn), Number((req as any).qtyFromAllotment ?? 0));
        await this.allocation.release(
          tx, req.inventoryItemId, (req as any).projectId ?? null, Number(qtyToReturn), returnedToTag,
        );
      }
      // Wind the tally down by what went back on the tag, so a partial return
      // followed by another one cannot hand the tag the same units twice.
      if (returnedToTag > 0) {
        await tx.componentRequest.update({
          where: { id },
          data: { qtyFromAllotment: { decrement: new Prisma.Decimal(returnedToTag) } },
        });
      }
      const newStock = Number(updatedItem.stock);
      const computedStatus = computeStockStatus(newStock);
      if (updatedItem.status !== computedStatus) {
        await tx.inventoryItem.update({
          where: { id: req.inventoryItemId },
          data: { status: computedStatus },
        });
      }

      const updatedReq = await tx.componentRequest.findUnique({ where: { id } });

      await this.approvalHistory.logAction(tx, 'REQUEST', id, 'RETURNED', currentUser.id, dto.notes);

      // Log inventory event
      await this.inventoryEventService.logEvent(tx, {
        inventoryItemId: req.inventoryItemId,
        eventType: InventoryEventType.RETURN,
        // The change to STOCK. A damaged return never re-enters stock (it is
        // recorded as disposed above), so the ledger moved +qty while the shelf
        // did not, and the Returns total counted parts nobody could use. The
        // quantity still reads in the notes.
        quantityChange: isDamaged ? 0 : qtyToReturn,
        stockAfter: newStock,
        componentRequestId: id,
        performedById: dto.returnedById || currentUser.id,
        disposition,
        // Name the condition that was actually recorded rather than collapsing
        // everything that isn't "damaged" into "good condition" — "Used /
        // Partially Consumed" and "Tested" both used to read back as good.
        notes: isDamaged
          ? `Returned damaged — ${qtyToReturn} written off, not back in stock — ${dto.notes || 'No notes'}`
          : `Returned (${effectiveCondition || 'good condition'}) — ${dto.notes || 'No notes'}`,
      });

      // Notify the user that their return was confirmed. Routed through
      // NotificationsService rather than a raw tx.notification.create: the
      // service also pushes over the socket, so the recipient's badge updates
      // live and a desktop popup fires. Writing the row directly created the
      // notification but delivered it silently — it only appeared on the next
      // page load. (`inventoryItem` is optional-chained because the include
      // doesn't filter soft-deleted items.)
      await this.notifications.createNotification(
        {
          userId: req.createdById,
          type: NotificationType.INFO,
          title: `Return confirmed — ${req.serialNo}`,
          message: `Your return of ${req.inventoryItem?.name ?? 'the item'} has been confirmed by the inventory team.`,
          relatedEntityId: id,
          relatedEntityType: 'REQUEST',
        },
        tx,
      );

      return updatedReq;
    });
  }
}

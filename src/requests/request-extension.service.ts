import { fmtDateIST } from '../common/utils/ist-day.util';
import { assertMayActOnLoan } from './loan-scope.util';
import { lockRow } from '../common/utils/row-lock.util';
import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaClient, RequestStatus, UserRole } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { ApprovalHistoryService } from '../approval-history';
import { NotificationsService } from '../notifications/notifications.service';
import { CommunicationGateway } from '../communication/gateway';
import { CreateExtensionDto } from './dto';
import { RequestsService } from './requests.service';
import { managerCoversUser, managerScopeUserWhere, managersCoveringUser } from '../common/utils/manager-scope.util';

@Injectable()
export class RequestExtensionService {
  constructor(
    private prisma: PrismaClient,
    private approvalHistory: ApprovalHistoryService,
    private notifications: NotificationsService,
    private requestsService: RequestsService,
    private gateway: CommunicationGateway
  ) {}

  /**
   * Post an extension request.
   * Hardened against two abuse paths:
   *   1. Indefinite loans via repeated extensions (cap at 3 approved extensions).
   *   2. Sneaking TEMPORARY → PERMANENT through the extension flow (extensions
   *      can only adjust duration; converting to permanent requires a fresh
   *      request that goes through approval at the proper amount tier).
   */
  private static readonly MAX_EXTENSIONS = 3;

  async createExtension(currentUser: AuthenticatedUser, requestId: string, dto: CreateExtensionDto) {
    const req = await this.prisma.componentRequest.findUnique({
      where: { id: requestId },
      include: {
        inventoryItem: { select: { name: true } },
        responsiblePersons: { select: { userId: true } },
      },
    });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== RequestStatus.IN_USE && req.status !== RequestStatus.OVERDUE) {
      throw new BadRequestException('Can only request extension for items in use or overdue');
    }

    // Ownership guard — without this, any USER could request an extension on
    // ANYONE's live loan (spamming the approver queue and extending others'
    // loans). Self-service roles (USER/LAB) may only extend a request they
    // raised or are a responsible person on. Elevated roles (ADMIN/MANAGER/
    // SUPER_ADMIN/INVENTORY/PROCUREMENT) can act on behalf; the approval step is
    // separately scoped/self-blocked.
    // Inventory, Procurement and Finance roles can raise requests too, and may
    // extend their own loans on the same terms as a user — not anyone's.
    if (['USER', 'LAB', 'INVENTORY', 'PROCUREMENT', 'FINANCE', 'ASSOCIATE_FINANCE'].includes(currentUser.role)) {
      const isOwner = req.createdById === currentUser.id;
      const isResponsible = req.responsiblePersons.some(
        (rp: { userId: string }) => rp.userId === currentUser.id,
      );
      if (!isOwner && !isResponsible) {
        throw new ForbiddenException(
          'You can only request an extension for a loan you raised or are responsible for.',
        );
      }
    }

    await assertMayActOnLoan(this.prisma, currentUser, req as any, 'request an extension');

    if (dto.newNature === 'PERMANENT' && req.nature === 'TEMPORARY') {
      throw new BadRequestException(
        'Extensions cannot convert a temporary loan to permanent. Please return the item and raise a new permanent request.',
      );
    }

    // Block stacking: only ONE pending extension per request at a time. The
    // MAX_EXTENSIONS cap below only counts *approved* rows, so without this a
    // requester could hit "Request Extension" repeatedly and pile up duplicate
    // PENDING rows for the same item — spamming the approver queue and making
    // it look like nothing happened (each click just silently 201'd).
    const alreadyPending = await this.prisma.extensionRequest.findFirst({
      where: { componentRequestId: requestId, status: RequestStatus.PENDING },
      select: { id: true },
    });
    if (alreadyPending) {
      throw new BadRequestException(
        'An extension request for this item is already pending approval. Please wait for it to be reviewed.',
      );
    }

    const priorApproved = await this.prisma.extensionRequest.count({
      where: { componentRequestId: requestId, status: RequestStatus.APPROVED },
    });
    if (priorApproved >= RequestExtensionService.MAX_EXTENSIONS) {
      throw new BadRequestException(
        `Maximum of ${RequestExtensionService.MAX_EXTENSIONS} extensions reached for this request. Please return the item and raise a new request if you need it longer.`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const ext = await tx.extensionRequest.create({
        data: {
          componentRequestId: requestId,
          newNature: dto.newNature,
          newDurationValue: dto.newDurationValue,
          newDurationUnit: dto.newDurationUnit,
          reason: dto.reason,
          status: RequestStatus.PENDING,
        },
      });

      await this.approvalHistory.logAction(tx, 'EXTENSION', ext.id, 'CREATED', currentUser.id);

      // Ping the approver(s) so the extension actually lands in someone's queue
      // instead of sitting silently as PENDING (the "no action followed it" gap).
      // Mirrors the request-creation flow: notify the requester's direct
      // manager(s); if they have none, fall back to the department's admins. The
      // COMPONENT_REQUEST entity link routes them to Approvals → Pending Extensions.
      const itemName = req.inventoryItem?.name || 'an item';
      // The REQUEST's owner's managers — whoever covers them, by direct link or
      // department tree. Keyed on the caller, a responsible person (or the
      // inventory clerk acting for someone) pinged their own managers, and the
      // person who can actually approve might never hear.
      const managerLinks = (await managersCoveringUser(tx, req.createdById))
        .filter((m: string) => m !== currentUser.id)
        .map((managerId: string) => ({ managerId }));
      if (managerLinks.length > 0) {
        await this.notifications.createManyNotifications(
          managerLinks.map((link: { managerId: string }) => ({
            userId: link.managerId,
            type: 'APPROVAL' as const,
            title: `Extension requested — ${req.serialNo}`,
            message: `${currentUser.name} requested more time on ${itemName} (${req.serialNo}). Please review under Pending Extensions.`,
            relatedEntityId: requestId,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
          tx,
        );
      } else if (req.departmentId) {
        const deptAdmins = await tx.adminDepartment.findMany({
          // Approvers only. AdminDepartment is overloaded: for an ADMIN it means
          // "administers this department", for a LAB user it means "this lab serves
          // it" (users.service.ts). Approval here is gated to ADMIN/MANAGER/SUPER_ADMIN,
          // and only ADMIN and LAB populate this table — so an unfiltered audience
          // asked LAB members to approve what the guard then refuses them.
          where: { departmentId: req.departmentId, user: { role: UserRole.ADMIN } },
          select: { userId: true },
        });
        await this.notifications.createManyNotifications(
          deptAdmins
            .filter((ad: { userId: string }) => ad.userId !== currentUser.id)
            .map((ad: { userId: string }) => ({
              userId: ad.userId,
              type: 'APPROVAL' as const,
              title: `Extension requested — ${req.serialNo}`,
              message: `${currentUser.name} requested more time on ${itemName} (${req.serialNo}). No direct manager — admin review needed.`,
              relatedEntityId: requestId,
              relatedEntityType: 'COMPONENT_REQUEST',
            })),
          tx,
        );
      }

      return ext;
    });
  }

  /**
   * Pending extensions awaiting an approver's decision. Returns ONLY
   * extensions whose parent request is still IN_USE / OVERDUE: a stale PENDING
   * extension on a since-returned/consumed/disposed request can no longer be
   * approved (approveExtension re-checks parent status inside its tx and 400s),
   * so surfacing it here would only dangle a button that fails.
   *
   * Scoped exactly like approveExtension, so every row shown is one the
   * caller can actually decide: a MANAGER sees their team's (reports +
   * department), an ADMIN their administered departments, SUPER_ADMIN all;
   * never the caller's own. It used to be org-wide for everyone — a Software
   * manager saw a Hardware extension, and Approve then refused them.
   * Newest-last so the oldest waiting request is on top.
   */
  async listPendingExtensions(
    currentUser: AuthenticatedUser,
    opts: { take?: number; skip?: number } = {},
  ) {
    // Server-paginated: the queue used to return EVERY pending extension in one
    // unbounded array, so a long-lived org could pull thousands of rows into
    // the approver's browser. Cap + page it like the other list endpoints.
    const take = Math.min(opts.take ?? 200, 500);
    const skip = opts.skip ?? 0;
    const componentRequest: any = {
      status: { in: [RequestStatus.IN_USE, RequestStatus.OVERDUE] },
      createdById: { not: currentUser.id },
    };
    // FINANCE: as Associate Finance's manager (managerCoversUser / managerScopeUserWhere).
    if (currentUser.role === 'MANAGER' || currentUser.role === 'FINANCE') {
      componentRequest.createdBy = await managerScopeUserWhere(this.prisma, currentUser);
    } else if (currentUser.role === 'ADMIN') {
      componentRequest.departmentId = { in: (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId) };
    }
    const where = { status: RequestStatus.PENDING, componentRequest };
    const [items, total] = await Promise.all([
      this.prisma.extensionRequest.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        take,
        skip,
        include: {
          componentRequest: {
            select: {
              id: true,
              serialNo: true,
              nature: true,
              durationValue: true,
              durationUnit: true,
              dueDate: true,
              qtyRequested: true,
              qtyIssued: true,
              status: true,
              inventoryItem: { select: { id: true, name: true, unit: true } },
              createdBy: { select: { id: true, name: true, email: true } },
              department: { select: { id: true, name: true } },
              project: { select: { id: true, name: true } },
            },
          },
        },
      }),
      this.prisma.extensionRequest.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Approves an extension and updates the request due date.
   */
  /**
   * An approver declines a loan extension.
   *
   * The gap this fills: the extension flow had an approve path and nothing
   * else. A decision of "no" had nowhere to go, so the row stayed PENDING
   * forever — and `createExtension` refuses a second attempt while one is open
   * ("An extension request for this item is already pending approval"), so the
   * borrower could never submit a corrected or renewed request. The approver's
   * queue also kept showing a decision they had already made verbally. The
   * RequestStatus enum already had REJECTED; only the code path was missing.
   *
   * Guards are identical to approveExtension — you cannot decide your own
   * extension, a MANAGER is limited to their reports plus their department
   * subtree, and an ADMIN to the departments they administer. Declining is as
   * consequential as granting: it is what stops the borrower re-asking.
   *
   * Deliberately NOT gated on the parent request's status, unlike approve.
   * Approving has to refuse a stale extension because it would resurrect a
   * returned or consumed item back to IN_USE; declining only closes the row, so
   * it stays available as the way to clear a PENDING extension whose parent has
   * since moved on. (One such row exists in the live data: an extension on
   * REQ-121, whose parent is CONSUMED. It blocks nothing — `createExtension`
   * already refuses a non-active parent — but there was previously no action in
   * the entire system that could clear it.)
   */
  async rejectExtension(currentUser: AuthenticatedUser, extensionId: string, reason: string) {
    const trimmed = (reason || '').trim();
    if (!trimmed) {
      throw new BadRequestException('A reason is required when declining an extension.');
    }

    const ext = await this.prisma.extensionRequest.findUnique({
      where: { id: extensionId },
      include: { componentRequest: true },
    });

    if (!ext) throw new NotFoundException('Extension not found');
    if (ext.status !== RequestStatus.PENDING) throw new BadRequestException('Extension is already processed');

    if (ext.componentRequest.createdById === currentUser.id) {
      throw new ForbiddenException('You cannot decline an extension for a request you raised.');
    }
    // FINANCE: as Associate Finance's manager (managerCoversUser / managerScopeUserWhere).
    if (currentUser.role === 'MANAGER' || currentUser.role === 'FINANCE') {
      const covers = await managerCoversUser(this.prisma, currentUser, ext.componentRequest.createdById);
      if (!covers) {
        throw new ForbiddenException('You can only decline extensions for your own reports, or for your department and the departments under it.');
      }
    } else if (currentUser.role === 'ADMIN') {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(ext.componentRequest.departmentId)) {
        throw new ForbiddenException('You can only decline extensions from departments you administer.');
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Atomic claim on the status, same as approve: two approvers acting at
      // once (or one declining while another approves) must not both land.
      const claim = await tx.extensionRequest.updateMany({
        where: { id: extensionId, status: RequestStatus.PENDING },
        data: {
          status: RequestStatus.REJECTED,
          // The single decision-maker column. Named for the approve path, but
          // `status` says which way the decision went, and leaving it null
          // would lose who declined.
          approvedById: currentUser.id,
        },
      });
      if (claim.count === 0) {
        throw new BadRequestException('Extension is already processed');
      }

      // Nothing on the parent request changes: the loan keeps its existing
      // nature, duration and due date, and an OVERDUE loan stays overdue. A
      // decline means "no more time", not a state transition.
      await this.approvalHistory.logAction(
        tx, 'EXTENSION', extensionId, 'REJECTED', currentUser.id, trimmed,
      );

      // Tell the borrower, with the reason and the due date that still stands —
      // otherwise the only signal is being able to ask again, which reads like
      // their first request vanished.
      if (ext.componentRequest.createdById) {
        const due = ext.componentRequest.dueDate;
        await this.notifications.createNotification(
          {
            userId: ext.componentRequest.createdById,
            type: 'WARNING',
            title: `Extension declined — ${ext.componentRequest.serialNo}`,
            message:
              `${currentUser.name} declined your extension request. Reason: ${trimmed}.` +
              (due ? ` The due date is unchanged: ${fmtDateIST(due)}.` : ''),
            relatedEntityId: ext.componentRequestId,
            relatedEntityType: 'COMPONENT_REQUEST',
          },
          tx,
        );
      }
    });

    return { ok: true, extensionId, requestId: ext.componentRequestId };
  }

  async approveExtension(currentUser: AuthenticatedUser, extensionId: string) {
    const ext = await this.prisma.extensionRequest.findUnique({ 
        where: { id: extensionId },
        include: { componentRequest: true } 
    });
    
    if (!ext) throw new NotFoundException('Extension not found');
    if (ext.status !== RequestStatus.PENDING) throw new BadRequestException('Extension is already processed');

    // Self-approval + scope guard — mirror approveRequestInTx. Without this any
    // approver could rubber-stamp their own extension, and any MANAGER could
    // approve any extension org-wide (the endpoint's @Roles doesn't scope to
    // team/department). The borrower is the parent request's creator.
    if (ext.componentRequest.createdById === currentUser.id) {
      throw new ForbiddenException('You cannot approve an extension for a request you raised.');
    }
    // FINANCE: as Associate Finance's manager (managerCoversUser / managerScopeUserWhere).
    if (currentUser.role === 'MANAGER' || currentUser.role === 'FINANCE') {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone
      // in a sub-department with no reporting line.
      const covers = await managerCoversUser(this.prisma, currentUser, ext.componentRequest.createdById);
      if (!covers) {
        throw new ForbiddenException('You can only approve extensions for your own reports, or for your department and the departments under it.');
      }
    } else if (currentUser.role === 'ADMIN') {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(ext.componentRequest.departmentId)) {
        throw new ForbiddenException('You can only approve extensions from departments you administer.');
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Atomic claim — guard on status INSIDE the tx. Two concurrent approvals
      // could both pass the findUnique check above; without this conditional
      // claim the second would re-extend the due date and overwrite approvedById.
      const claim = await tx.extensionRequest.updateMany({
        where: { id: extensionId, status: RequestStatus.PENDING },
        data: {
          status: RequestStatus.APPROVED,
          approvedById: currentUser.id,
        },
      });
      if (claim.count === 0) {
        throw new BadRequestException('Extension is already processed');
      }

      // Re-read the parent INSIDE the tx. A stale PENDING extension on a
      // request that was since RETURNED/CONSUMED/DISPOSED must NOT resurrect it
      // back to IN_USE — that would let an already-returned item (whose stock
      // was already credited back) be returned/disposed a second time.
      // The loan is locked before its status is checked: a return landing at
      // this moment was otherwise flipped back to In use (see lockRow).
      await lockRow(tx, 'ComponentRequest', ext.componentRequestId);
      const parent = await tx.componentRequest.findUnique({
        where: { id: ext.componentRequestId },
        include: { inventoryItem: { select: { name: true } } },
      });
      if (!parent) throw new NotFoundException('Request not found');
      if (parent.status !== RequestStatus.IN_USE && parent.status !== RequestStatus.OVERDUE) {
        throw new BadRequestException(`Cannot extend a request in ${parent.status} state`);
      }
      // Captured BEFORE the update flips it back to IN_USE, so the inventory
      // notice below can say whether this cleared an overdue state.
      const wasOverdue = parent.status === RequestStatus.OVERDUE;

      // Calculate the new due date by extending from whichever is LATER — the
      // existing due date or now. A loan that still has time left stacks the
      // extension onto its remaining window; an already-overdue loan gets a fresh
      // full window from approval. (Extending from a lapsed due date would barely
      // add any time, defeating the point of granting the extension.) A loan with
      // no due date (parent.dueDate null) also extends from now.
      let newDueDate = null;
      if (ext.newNature !== 'PERMANENT') {
          const now = new Date();
          const baseDate = parent.dueDate && parent.dueDate > now ? parent.dueDate : now;
          newDueDate = this.requestsService.computeDueDate(baseDate, ext.newDurationValue, ext.newDurationUnit);
      }

      const updatedReq = await tx.componentRequest.update({
        where: { id: ext.componentRequestId },
        data: {
          nature: ext.newNature,
          durationValue: ext.newDurationValue,
          durationUnit: ext.newDurationUnit,
          dueDate: newDueDate,
          status: RequestStatus.IN_USE, // clears OVERDUE if it was set
        },
      });

      await this.approvalHistory.logAction(tx, 'EXTENSION', extensionId, 'APPROVED', currentUser.id);

      // Close the loop: tell the requester their extension went through (and the
      // new due date). Without this the only signal was the OVERDUE badge quietly
      // clearing on their next page load.
      if (parent.createdById) {
        await this.notifications.createNotification(
          {
            userId: parent.createdById,
            type: 'APPROVAL',
            title: `Extension approved — ${parent.serialNo}`,
            message: newDueDate
              ? `Your extension request was approved. New due date: ${fmtDateIST(newDueDate)}.`
              : `Your extension request was approved.`,
            relatedEntityId: parent.id,
            relatedEntityType: 'COMPONENT_REQUEST',
          },
          tx,
        );
      }

      // Tell INVENTORY too: they run the returns desk and chase overdue loans
      // (the Returns page lists IN_USE/OVERDUE items + a "remind to return"
      // button). An approved extension moves the expected-return date, so
      // without this they'd keep chasing a borrower who was just granted more
      // time. The 'REQUEST' entity link routes them to /inventory/returns,
      // where the new due date + cleared-overdue status are already reflected.
      const itemName = parent.inventoryItem?.name || 'An item';
      const inventoryUsers = await tx.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      // Recipients of both the DB notification AND the live socket nudge below:
      // every INVENTORY user except whoever approved (they aren't staring at the
      // Returns desk waiting on their own action to land).
      const inventoryUserIds = inventoryUsers
        .map((u: { id: string }) => u.id)
        .filter((id: string) => id !== currentUser.id);
      await this.notifications.createManyNotifications(
        inventoryUserIds.map((userId: string) => ({
            userId,
            type: 'INFO' as const,
            title: `Loan extended — ${parent.serialNo}`,
            message: newDueDate
              ? `${itemName} (${parent.serialNo}) was extended${wasOverdue ? ' — no longer overdue' : ''}. New due date: ${fmtDateIST(newDueDate)}.`
              : `${itemName} (${parent.serialNo}) was converted to a permanent loan — no return expected.`,
            relatedEntityId: parent.id,
            relatedEntityType: 'REQUEST',
          })),
        tx,
      );

      return { updatedReq, inventoryUserIds, newDueDate, serialNo: parent.serialNo, requestId: parent.id };
    });

    // AFTER commit (never inside the tx): push a live "returns updated" nudge so
    // any connected inventory user's Returns desk refetches immediately — the
    // row's new due date / cleared-overdue status is already persisted above.
    // Outside the tx so we never emit a change that then rolls back; best-effort
    // so a socket hiccup can't fail an approval that already succeeded.
    this.gateway.emitToUsers(result.inventoryUserIds, {
      type: 'returns:updated',
      requestId: result.requestId,
      serialNo: result.serialNo,
      dueDate: result.newDueDate ? result.newDueDate.toISOString() : null,
    });

    return result.updatedReq;
  }
}

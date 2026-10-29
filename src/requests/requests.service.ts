import { fmtDateIST } from '../common/utils/ist-day.util';
import { lockRow } from '../common/utils/row-lock.util';
import { raiseScopeProblem } from '../common/utils/raise-scope.util';
import { searchTextWhere } from '../inventory/item-name.util';
import { normaliseSerialSearch } from '../common/utils/serial-search.util';
import { Injectable, NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { ASSIGNABLE_USER } from '../common/utils/assignable-user.util';
import { PrismaClient, RequestStatus, Nature, UserRole, InventoryEventType, ItemDisposition } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { ApprovalHistoryService } from '../approval-history';
import { InventoryEventService } from '../inventory/inventory-event.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CreateRequestDto, ReviseRequestDto } from './dto';
import { generateSerial } from '../common/utils/serial-generator.util';
import { buildDepartmentScope, getAdminDepartmentIds, narrowDepartmentFilter } from '../common/utils/department-scope.util';
import { computeStockStatus } from '../common/utils/stock-status.util';
import { NON_ASSIGNABLE_RESPONSIBLE_ROLES } from '../common/utils/assignable-roles.util';
import { BomFulfillmentService } from '../bom-lists/bom-fulfillment.service';
import { InventoryAllocationService } from '../inventory/inventory-allocation.service';
import { managerCoversUser, managerScopeUserWhere, managersCoveringUser } from '../common/utils/manager-scope.util';

@Injectable()
export class RequestsService {
  constructor(
    private prisma: PrismaClient,
    private approvalHistory: ApprovalHistoryService,
    private inventoryEventService: InventoryEventService,
    private notifications: NotificationsService,
    private bomFulfillment: BomFulfillmentService,
    private allocation: InventoryAllocationService,
  ) {}

  /**
   * Helper to compute a due date adding duration to the base date.
   */
  computeDueDate(baseDate: Date, value: number, unit: string): Date {
    const date = new Date(baseDate);
    if (unit === 'MINUTES') date.setMinutes(date.getMinutes() + value);
    else if (unit === 'HOURS') date.setHours(date.getHours() + value);
    else if (unit === 'DAYS') date.setDate(date.getDate() + value);
    else if (unit === 'WEEKS') date.setDate(date.getDate() + (value * 7));
    else if (unit === 'MONTHS') date.setMonth(date.getMonth() + value);
    return date;
  }

  /**
   * Creates a new component request. Public entry that wraps the work in its
   * own $transaction. Single-request callers (the existing POST /requests
   * endpoint) hit this.
   */
  async create(currentUser: AuthenticatedUser, dto: CreateRequestDto) {
    return this.prisma.$transaction(async (tx) => {
      return this.createInTx(tx, currentUser, dto);
    });
  }

  /**
   * Transactional core of request creation. Pulled out so the BOM-list submit
   * flow can call it N times inside ONE outer transaction (atomic batch spawn:
   * if any line fails validation, the whole BOM submission rolls back instead
   * of leaving orphan partial requests).
   *
   * `opts.bomListId` is set when this request is being spawned as part of a
   * BOM submission so the back-ref chip ("from BOM-005") can render later.
   * `opts.suppressManagerNotifications` skips the per-line manager pings —
   * the BOM submitter sends ONE summary notification per stakeholder
   * instead, to avoid spamming approvers with N near-identical messages.
   */
  async createInTx(
    tx: any,
    currentUser: AuthenticatedUser,
    dto: CreateRequestDto,
    opts: { bomListId?: string; suppressManagerNotifications?: boolean; skipStockCheck?: boolean; createdById?: string } = {},
  ) {
    const item = await tx.inventoryItem.findUnique({ where: { id: dto.inventoryItemId } });
    if (!item) throw new NotFoundException('Inventory item not found');

    // Visibility gate: "if you can't see it, you can't request it". Inventory
    // is department-scoped — the list and GET /inventory/:id already hide
    // (and 403) non-shared items owned by other departments, but this path
    // used to accept any item id the caller could guess, letting a USER in
    // dept B raise (and auto-approve) a request against dept A's private
    // stock. Mirrors `inventory.service.scopedWhere`.
    //
    // Skipped for BOM-spawned requests (`opts.bomListId` set). Those come
    // from BomListsService, where `currentUser` is the APPROVER running the
    // transaction rather than the requester, so checking their department
    // would 403 legitimate approvals; the lines were vetted when the BOM was
    // built/submitted, and failing here would blow up an already-approved
    // BOM mid-transaction. `opts` is internal-only — the public POST
    // /requests entry (`create` above) passes none — so this can't be
    // reached from user input.
    if (!opts.bomListId) {
      await this.assertItemRequestable(tx, currentUser, item);
      const deptProblem = raiseScopeProblem(currentUser as any, dto.departmentId);
      if (deptProblem) throw new ForbiddenException(deptProblem);
    }

    // BOM-routing path bypasses the stock guard because routeBom has
    // already partitioned the lines — anything reaching this call site
    // from routing is guaranteed in-stock at the moment routeBom checked.
    // (If stock drifted between routeBom's check and here, that's a tight
    // race we accept; the worst case is the spawned request lands at
    // APPROVED with qty > current stock, which the inventory clerk's
    // back-order flow handles cleanly anyway.)
    // A loan of 0 days was due the moment it was issued and flagged overdue by
    // the next minute's sweep.
    if (dto.nature === Nature.TEMPORARY && !(Number(dto.durationValue) >= 1)) {
      throw new BadRequestException('A temporary loan needs a duration of at least 1.');
    }
    if (!opts.skipStockCheck && dto.qtyRequested > Number(item.stock)) {
      throw new BadRequestException(`Cannot request ${dto.qtyRequested} of "${item.name}". Only ${item.stock} available.`);
    }

    // Only USER/MANAGER/ADMIN can be ADDED as accountable parties — LAB
    // (read-only viewer) and the global operational roles (PROCUREMENT/
    // INVENTORY/FINANCE/ASSOCIATE_FINANCE), plus SUPER_ADMIN, are blocked.
    // The creator is exempt: they're auto-added as "Me" and stay accountable
    // for their own request even if their role is one of the blocked ones.
    // Fail loud (not silent drop) on unresolved UUIDs — see the matching
    // note in indents.service.ts/createInTx for the rationale.
    const respIds = dto.responsiblePersonIds.length > 0
      ? (await tx.user.findMany({
          where: {
            id: { in: dto.responsiblePersonIds },
            ...ASSIGNABLE_USER,
            OR: [
              { role: { notIn: NON_ASSIGNABLE_RESPONSIBLE_ROLES } },
              { id: currentUser.id },
            ],
          },
          select: { id: true },
        })).map((u: any) => u.id)
      : [];
    if (respIds.length !== dto.responsiblePersonIds.length) {
      const missing = dto.responsiblePersonIds.filter((id) => !respIds.includes(id));
      throw new BadRequestException(
        `One or more selected responsible persons no longer exist or aren't assignable: ${missing.join(', ')}. Refresh and pick again.`,
      );
    }

    // Category-driven approval gate: if the inventory item's category is marked
    // "needs approval" by Inventory, the request waits for a manager. Otherwise it's
    // auto-approved and goes straight to the inventory issue queue.
    const setting = await tx.categorySetting.findUnique({ where: { category: item.category } });
    const needsApproval = setting?.needsApproval ?? false;
    const initialStatus = needsApproval ? RequestStatus.PENDING : RequestStatus.APPROVED;

    const serialNo = await generateSerial(tx, 'componentRequest', 'REQ');

    let dueDate = null;
    if (dto.nature === Nature.TEMPORARY) {
      // Assume due date calculates from "now", ideally it computes upon issuance
      dueDate = this.computeDueDate(new Date(), dto.durationValue, dto.durationUnit);
    }

    // Owner = who the request belongs to AND who chose the responsible persons:
    // the caller on a direct request, or the BOM creator on a routed spawn
    // (opts.createdById). Attribution + the self-skip below key off this, NOT
    // currentUser (who on a BOM route is just the approver running the tx).
    const ownerId = opts.createdById ?? currentUser.id;

    // Snapshot the requester's room onto the request — see the labId note in
    // schema.prisma for why this is stamped rather than read live. Keyed off
    // ownerId, NOT currentUser: on a BOM-routed spawn currentUser is the
    // approver, and stamping their room would file the request under the
    // wrong lab entirely. One indexed PK lookup.
    const ownerLab = await tx.user.findUnique({
      where: { id: ownerId },
      select: { labId: true },
    });

    const request = await tx.componentRequest.create({
      data: {
        serialNo,
        inventoryItemId: dto.inventoryItemId,
        qtyRequested: dto.qtyRequested,
        projectId: dto.projectId,
        nature: dto.nature,
        durationValue: dto.durationValue,
        durationUnit: dto.durationUnit,
        departmentId: dto.departmentId,
        labId: ownerLab?.labId ?? null,
        // Owner = the requester. Normally that's the caller, but a BOM-routed
        // spawn passes opts.createdById = the BOM creator so the request lands
        // in the creator's feed (and their manager's queue) rather than the
        // approver's. approvedById below stays the actual approver.
        createdById: ownerId,
        dueDate,
        status: initialStatus,
        ...(needsApproval ? {} : { approvedById: currentUser.id, approvedAt: new Date() }),
        ...(opts.bomListId ? { bomListId: opts.bomListId } : {}),
        responsiblePersons: {
          create: respIds.map((id: string) => ({ userId: id }))
        }
      },
    });

    await this.approvalHistory.logAction(
      tx, 'REQUEST', request.id,
      needsApproval ? 'CREATED' : 'AUTO_APPROVED',
      currentUser.id,
      needsApproval ? undefined : `Auto-approved: category "${item.category}" does not require approval.`,
    );

    // Notify everyone the owner named as responsible (super-admin already
    // stripped). Skip the owner themselves, and credit the owner — not
    // currentUser, who on a BOM route is the approver, not who picked them.
    const adderName =
      ownerId === currentUser.id
        ? currentUser.name
        : (await tx.user.findUnique({ where: { id: ownerId }, select: { name: true } }))?.name ?? 'the requester';
    await this.notifications.createManyNotifications(
      respIds
        .filter((rpId: string) => rpId !== ownerId)
        .map((rpId: string) => ({
          userId: rpId,
          type: 'INFO' as const,
          title: `Added to a request — ${serialNo}`,
          message: `${adderName} added you. You'll get updates here as it moves along.`,
          relatedEntityId: request.id,
          relatedEntityType: 'COMPONENT_REQUEST',
        })),
      tx,
    );

    // Approver notification: when the category gates approval, ping the
    // creator's direct manager(s) so the request shows up in their queue
    // instead of just sitting there silently. Without this, requesters had
    // to nudge their manager by hand for every pending request.
    // Skipped for BOM-list spawns — the BOM submit sends ONE summary
    // notification per manager covering all N lines, instead of N pings.
    if (needsApproval && !opts.suppressManagerNotifications) {
      // Everyone who can actually approve this: explicit reporting lines plus
      // any manager whose department subtree contains the requester's. Keyed
      // off the same helper as the approve check, so a request can never be
      // approvable by someone who was never told about it.
      const managerIds = await managersCoveringUser(tx, currentUser.id);
      await this.notifications.createManyNotifications(
        managerIds.map((managerId: string) => ({
          userId: managerId,
          type: 'INFO' as const,
          title: `Approval needed — ${serialNo}`,
          message: `${currentUser.name} requested ${dto.qtyRequested}× ${item.name}. Please review and approve.`,
          relatedEntityId: request.id,
          relatedEntityType: 'COMPONENT_REQUEST',
        })),
        tx,
      );
      // Fallback: nobody covers this requester at all — no reporting line and
      // no manager anywhere up their department tree — so ping the department
      // admins rather than let the request stall on an approver who does not
      // exist. Department coverage makes this rarer than it was, not impossible:
      // a department with no manager above it still lands here.
      if (managerIds.length === 0) {
        const deptAdmins = await tx.adminDepartment.findMany({
          // Approvers only. AdminDepartment is overloaded: for an ADMIN it means
          // "administers this department", for a LAB user it means "this lab serves
          // it" (users.service.ts). Approval here is gated to ADMIN/MANAGER/SUPER_ADMIN,
          // and only ADMIN and LAB populate this table — so an unfiltered audience
          // asked LAB members to approve what the guard then refuses them.
          where: { departmentId: dto.departmentId, user: { role: UserRole.ADMIN } },
          select: { userId: true },
        });
        await this.notifications.createManyNotifications(
          deptAdmins
            .filter((ad: { userId: string }) => ad.userId !== currentUser.id)
            .map((ad: { userId: string }) => ({
              userId: ad.userId,
              type: 'INFO' as const,
              title: `Approval needed — ${serialNo}`,
              message: `${currentUser.name} requested ${dto.qtyRequested}× ${item.name}. No direct manager — admin review needed.`,
              relatedEntityId: request.id,
              relatedEntityType: 'COMPONENT_REQUEST',
            })),
          tx,
        );
      }
    }

    // Auto-approved (un-gated category) requests land straight in the inventory
    // issue queue — ping every INVENTORY clerk so it surfaces in their bell, not
    // just as a silent sidebar badge (the "no notification came up" bug). Skipped
    // on the BOM-routing path (suppressManagerNotifications): routeBom sends ONE
    // consolidated "BOM routed" notification to inventory instead of N per-line
    // pings. INVENTORY is a global role — no department filter.
    if (!needsApproval && !opts.suppressManagerNotifications) {
      const inventoryUsers = await tx.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      await this.notifications.createManyNotifications(
        inventoryUsers
          .filter((u: { id: string }) => u.id !== currentUser.id)
          .map((u: { id: string }) => ({
            userId: u.id,
            type: 'INFO' as const,
            title: `New request to issue — ${serialNo}`,
            message: `${currentUser.name} requested ${dto.qtyRequested}× ${item.name} — ready to issue.`,
            relatedEntityId: request.id,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
        tx,
      );
    }

    return request;
  }

  /**
   * Throws ForbiddenException when `item` is an inventory row the caller is
   * not allowed to see. Deliberately re-uses `buildDepartmentScope` with the
   * SAME options `inventory.service.scopedWhere` passes, then ORs in
   * `isShared` the same way, so the request gate can never drift from what
   * the inventory list / detail endpoints show:
   *
   *  - SUPER_ADMIN + PROCUREMENT / INVENTORY / unscoped LAB => empty scope,
   *    nothing to enforce (they see all inventory).
   *  - ADMIN => their administered departments; LAB with assignments => those.
   *  - Everyone else => their own department.
   *  - `includeUnassigned: true` keeps `departmentId: null` items requestable.
   *  - `isShared: true` (the schema default) keeps org-wide consumables
   *    requestable by every department, which is the common case.
   *
   * The scope is evaluated with a second indexed lookup rather than in JS so
   * the Prisma filter shapes `buildDepartmentScope` returns stay the single
   * source of truth. `deletedAt` is intentionally NOT filtered here: this
   * mirrors `inventory.service.findOne` (the single-item analogue), which
   * also serves soft-deleted rows — closing that is a separate question from
   * the department leak.
   */
  private async assertItemRequestable(
    tx: any,
    currentUser: AuthenticatedUser,
    item: { id: string },
  ) {
    const deptScope = buildDepartmentScope(currentUser, {
      // FINANCE / ASSOCIATE_FINANCE join the org-wide roles here: they span all
      // departments, so they can request any component (full catalog), the same
      // way PROCUREMENT/INVENTORY already can.
      globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE],
      includeUnassigned: true,
      // Stock inherits UP the department tree, and this is a question about
      // stock: "may I draw on this shelf?" — the same question the inventory
      // list answers with includeAncestors, and the same rule the allocation
      // service follows.
      //
      // Without it the two halves disagreed: a user in a sub-department SAW
      // the parent's items in their inventory list and then got
      // "That item is not available to your department" on requesting one.
      // Visible but unusable, with nothing on screen explaining why — and the
      // apparent cure was for someone in stores to edit the item, which
      // silently rewrote its department rather than fixing anything.
      //
      // The narrow scope is still right for PAPERWORK — which requests and
      // indents you may READ (see the other call sites in this file). Drawing
      // on the parent's shelves is not a reason to see the parent's requests.
      includeAncestors: true,
    });
    // Empty object == global visibility; skip the round-trip entirely.
    if (Object.keys(deptScope).length === 0) return;

    const visible = await tx.inventoryItem.findFirst({
      where: { AND: [{ id: item.id }, { OR: [deptScope, { isShared: true }] }] },
      select: { id: true },
    });
    if (!visible) {
      throw new ForbiddenException('That item is not available to your department.');
    }
  }

  /**
   * Creator-facing revision of a not-yet-issued request. Powers the
   * highlighted-pencil edit on "My Component Requests" and the duplicate
   * guard's "edit instead of re-raising" route. Distinct from the
   * clerk-facing `updateRequest` (dept-scoped, edits issue fields): this
   * one is the REQUESTER editing their OWN request's intent — quantity /
   * project / nature / duration — before anything is issued.
   *
   * Rules:
   *  - Owner-only (createdById === caller). Admins/managers edit others'
   *    requests via updateRequest; revise is self-service.
   *  - Only PENDING or APPROVED (pre-issue). Once any qty is issued the
   *    intent is locked — stock has already moved.
   *  - Quantity is an absolute set (the modal pre-fills the current value),
   *    stock-guarded exactly like create.
   *  - Re-runs the category approval gate: a gated category drops back to
   *    PENDING (clearing the prior approval) so a manager re-signs off; an
   *    auto-approve category re-stamps APPROVED under the caller.
   *  - Notifies the approver(s) (gated only) + every INVENTORY clerk + the
   *    requester themself, and logs a REVISED history row.
   */
  async reviseRequest(currentUser: AuthenticatedUser, id: string, dto: ReviseRequestDto) {
    return this.prisma.$transaction(async (tx) => {
      // Locked before the status check below — see lockRow.
      await lockRow(tx, 'ComponentRequest', id);
      const existing = await tx.componentRequest.findUnique({
        where: { id },
        select: {
          id: true, serialNo: true, status: true, createdById: true,
          qtyRequested: true, nature: true, durationValue: true, durationUnit: true,
          departmentId: true, projectId: true,
          inventoryItem: { select: { id: true, name: true, stock: true, category: true } },
        },
      });
      if (!existing) throw new NotFoundException('Request not found.');

      // Owner-only. Ownership here isn't a secret (the row is already in the
      // caller's own list), so a clear 403 beats a misleading 404.
      if (existing.createdById !== currentUser.id) {
        throw new ForbiddenException('You can only edit requests you raised.');
      }

      // Pre-issue only. YET_TO_ISSUE / IN_USE / … are locked — changes there
      // go through the inventory clerk, not the requester.
      if (existing.status !== RequestStatus.PENDING && existing.status !== RequestStatus.APPROVED) {
        throw new BadRequestException('This request can no longer be edited — it has already been issued or closed.');
      }

      // Merge dto over the current row (partial edit — only sent fields move).
      const finalQty = dto.qtyRequested ?? Number(existing.qtyRequested);
      const finalNature = dto.nature ?? existing.nature;
      const finalDurationValue = dto.durationValue ?? existing.durationValue;
      const finalDurationUnit = dto.durationUnit ?? existing.durationUnit;

      // Stock guard — mirrors create. Pre-issue requests haven't reserved
      // stock, so the new absolute qty must fit current on-hand.
      if (finalQty > Number(existing.inventoryItem.stock)) {
        throw new BadRequestException(
          `Cannot request ${finalQty} of "${existing.inventoryItem.name}". Only ${existing.inventoryItem.stock} available.`,
        );
      }

      // Recompute dueDate only when nature/duration actually changed — don't
      // silently slide the deadline when the user only edits qty/project.
      // `undefined` = leave the stored dueDate untouched.
      let dueDate: Date | null | undefined = undefined;
      if (dto.nature !== undefined || dto.durationValue !== undefined || dto.durationUnit !== undefined) {
        if (finalNature === Nature.TEMPORARY) {
          if (finalDurationValue == null || !finalDurationUnit || Number(finalDurationValue) < 1) {
            throw new BadRequestException('Temporary requests need a duration of at least 1 and a unit.');
          }
          dueDate = this.computeDueDate(new Date(), finalDurationValue, finalDurationUnit);
        } else {
          dueDate = null; // permanent → no due date
        }
      }

      // Re-evaluate the approval gate against the item's category. Gated →
      // back to PENDING for fresh sign-off; ungated → re-auto-approve.
      const setting = await tx.categorySetting.findUnique({ where: { category: existing.inventoryItem.category } });
      const needsApproval = setting?.needsApproval ?? false;
      const newStatus = needsApproval ? RequestStatus.PENDING : RequestStatus.APPROVED;

      const updated = await tx.componentRequest.update({
        where: { id },
        data: {
          qtyRequested: finalQty,
          nature: finalNature,
          durationValue: finalDurationValue,
          durationUnit: finalDurationUnit,
          ...(dto.projectId !== undefined ? { projectId: dto.projectId } : {}),
          ...(dueDate !== undefined ? { dueDate } : {}),
          status: newStatus,
          ...(needsApproval
            ? { approvedById: null, approvedAt: null }
            : { approvedById: currentUser.id, approvedAt: new Date() }),
        },
        select: {
          id: true, serialNo: true, status: true, qtyRequested: true,
          nature: true, durationValue: true, durationUnit: true, dueDate: true,
          inventoryItem: { select: { id: true, name: true, unit: true } },
          department: { select: { id: true, name: true } },
        },
      });

      await this.approvalHistory.logAction(
        tx, 'REQUEST', id, 'REVISED', currentUser.id,
        `Edited by requester${dto.qtyRequested !== undefined && dto.qtyRequested !== Number(existing.qtyRequested) ? `: qty ${Number(existing.qtyRequested)} → ${finalQty}` : ''}.${needsApproval ? ' Re-approval required.' : ''}`,
      );

      // --- Notifications ------------------------------------------------
      const itemName = existing.inventoryItem.name;

      // Approver(s) — only when the category gates approval (no manager step
      // otherwise). Same manager-link → dept-admin fallback chain as create.
      if (needsApproval) {
        // Every manager who covers the requester — direct links and the
        // department tree — the same set create notifies. Direct links only
        // left department-level managers unaware, and fell through to telling
        // the admins "no direct manager" when there was one.
        const managerLinks = (await managersCoveringUser(tx, currentUser.id))
          .filter((m: string) => m !== currentUser.id)
          .map((managerId: string) => ({ managerId }));
        await this.notifications.createManyNotifications(
          managerLinks.map((link: { managerId: string }) => ({
            userId: link.managerId,
            type: 'INFO' as const,
            title: `Re-approval needed — ${existing.serialNo}`,
            message: `${currentUser.name} edited their request (now ${finalQty}× ${itemName}). Please review and approve again.`,
            relatedEntityId: id,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
          tx,
        );
        if (managerLinks.length === 0) {
          const deptAdmins = await tx.adminDepartment.findMany({
          // Approvers only. AdminDepartment is overloaded: for an ADMIN it means
          // "administers this department", for a LAB user it means "this lab serves
          // it" (users.service.ts). Approval here is gated to ADMIN/MANAGER/SUPER_ADMIN,
          // and only ADMIN and LAB populate this table — so an unfiltered audience
          // asked LAB members to approve what the guard then refuses them.
            where: { departmentId: existing.departmentId, user: { role: UserRole.ADMIN } },
            select: { userId: true },
          });
          await this.notifications.createManyNotifications(
            deptAdmins
              .filter((ad: { userId: string }) => ad.userId !== currentUser.id)
              .map((ad: { userId: string }) => ({
                userId: ad.userId,
                type: 'INFO' as const,
                title: `Re-approval needed — ${existing.serialNo}`,
                message: `${currentUser.name} edited their request (now ${finalQty}× ${itemName}). No direct manager — admin review needed.`,
                relatedEntityId: id,
                relatedEntityType: 'COMPONENT_REQUEST',
              })),
            tx,
          );
        }
      }

      // Inventory clerks fulfil these — a changed qty/intent on a request
      // they may soon issue is relevant. Fan out to every active INVENTORY
      // user (soft-delete middleware filters deleted rows).
      const inventoryUsers = await tx.user.findMany({
        where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
        select: { id: true },
      });
      await this.notifications.createManyNotifications(
        inventoryUsers
          .filter((u: { id: string }) => u.id !== currentUser.id)
          .map((u: { id: string }) => ({
            userId: u.id,
            type: 'INFO' as const,
            title: `Request revised — ${existing.serialNo}`,
            message: `${currentUser.name} updated ${existing.serialNo}: now ${finalQty}× ${itemName}.${needsApproval ? ' Awaiting re-approval.' : ''}`,
            relatedEntityId: id,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
        tx,
      );

      // The requester themself — confirmation receipt in their bell, and a
      // heads-up that re-approval is pending (when gated).
      await this.notifications.createNotification({
        userId: currentUser.id,
        type: 'INFO',
        title: `Request updated — ${existing.serialNo}`,
        message: needsApproval
          ? `Your request ${existing.serialNo} (now ${finalQty}× ${itemName}) was updated and sent back for manager approval.`
          : `Your request ${existing.serialNo} (now ${finalQty}× ${itemName}) was updated.`,
        relatedEntityId: id,
        relatedEntityType: 'COMPONENT_REQUEST',
      }, tx);

      return updated;
    });
  }

  /**
   * Requester-facing delete (withdraw) of a not-yet-issued request.
   *
   * Rules — deliberately identical to reviseRequest:
   *  - Owner-only (createdById === caller). Admins/managers don't withdraw
   *    others' requests here; they reject (which keeps an auditable REJECTED
   *    row). This is the requester pulling back their own ask.
   *  - Only PENDING or APPROVED (pre-issue). Once any qty is issued, stock has
   *    moved and the row is locked — deletion would orphan inventory history.
   *
   * Soft-delete: ComponentRequest is in SOFT_DELETE_MODELS, so `.delete()` is
   * rewritten by the Prisma middleware to `update { deletedAt }`. The row then
   * auto-vanishes from every list/count/detail query (the same middleware
   * injects `deletedAt: null` on reads) — no FK cascade, no stock to restore,
   * and the serialNo frees up on the partial unique index.
   */
  async deleteRequest(currentUser: AuthenticatedUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      // Locked before the status check below — see lockRow.
      await lockRow(tx, 'ComponentRequest', id);
      const existing = await tx.componentRequest.findUnique({
        where: { id },
        select: {
          id: true, serialNo: true, status: true, createdById: true,
          qtyRequested: true,
          inventoryItem: { select: { name: true } },
        },
      });
      if (!existing) throw new NotFoundException('Request not found.');

      // Owner-only — clear 403 over a misleading 404 (the row is in the
      // caller's own list, so ownership isn't a secret).
      if (existing.createdById !== currentUser.id) {
        throw new ForbiddenException('You can only delete requests you raised.');
      }

      // Pre-issue only — mirrors revise. YET_TO_ISSUE / IN_USE / … are locked.
      if (existing.status !== RequestStatus.PENDING && existing.status !== RequestStatus.APPROVED) {
        throw new BadRequestException('This request can no longer be deleted — it has already been issued or closed.');
      }

      // Log before the soft-delete so the history captures the final state.
      await this.approvalHistory.logAction(
        tx, 'REQUEST', id, 'DELETED', currentUser.id,
        `Request ${existing.serialNo} (${Number(existing.qtyRequested)}× ${existing.inventoryItem.name}) withdrawn by requester.`,
      );

      await tx.componentRequest.delete({ where: { id } });

      // An APPROVED request was sitting in Inventory's "to issue" queue; it
      // used to disappear from there with no word, mid-pick for all they knew.
      if (existing.status === RequestStatus.APPROVED) {
        const inventory = await tx.user.findMany({
          where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null, id: { not: currentUser.id } },
          select: { id: true },
        });
        await this.notifications.createManyNotifications(
          inventory.map((u: { id: string }) => ({
            userId: u.id,
            type: 'WARNING' as const,
            title: `Don't issue — ${existing.serialNo}`,
            message: `${currentUser.name} withdrew it (${Number(existing.qtyRequested)}× ${existing.inventoryItem.name}).`,
            relatedEntityId: id,
            relatedEntityType: 'COMPONENT_REQUEST',
          })),
          tx,
        );
      }

      return { message: 'Request deleted successfully' };
    });
  }

  /**
   * List requests with filters.
   */
  async findAll(currentUser: AuthenticatedUser, filters: { status?: RequestStatus; excludeStatus?: string; disposition?: string; excludeDisposition?: string; departmentId?: string; nature?: Nature; inventoryItemId?: string; createdByMe?: boolean; teamScope?: boolean; labId?: string; awaitingReturn?: boolean; issueSlip?: 'active' | 'history'; search?: string; includeDeleted?: boolean; regularOnly?: boolean; take?: number; skip?: number }) {
    const where: any = {
      // FINANCE/ASSOCIATE_FINANCE are org-wide here (matching indent-query and
      // inventory scope): they can raise requests under any department, so a
      // department filter would drop their OWN cross-department requests from
      // the createdByMe "My Component Requests" bucket on the I/P page.
      ...buildDepartmentScope(currentUser, {
        globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE],
      }),
    };
    const splitCsv = (v?: string) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
    // `status` accepts a single value (e.g. `IN_USE`) OR a comma-separated
    // list (→ `in`). `excludeStatus` is the inverse (→ `notIn`) so a history
    // tab can ask for "everything except the active bucket" in one query
    // (e.g. Inventory Requests history = NOT PENDING/APPROVED/YET_TO_ISSUE).
    // A lone single value still maps to `where.status = <value>` exactly as
    // before, so all existing callers are unaffected; the two compose into a
    // single `{ in, notIn }` object if both are ever supplied together.
    if (filters.status || filters.excludeStatus) {
      const statusFilter: any = {};
      if (filters.status) {
        const vals = splitCsv(filters.status);
        if (vals.length === 1 && !filters.excludeStatus) {
          where.status = vals[0];
        } else if (vals.length > 0) {
          statusFilter.in = vals;
        }
      }
      if (filters.excludeStatus) statusFilter.notIn = splitCsv(filters.excludeStatus);
      if (statusFilter.in || statusFilter.notIn) where.status = statusFilter;
    }
    // Requests raised on their own, not spawned from a BOM. The Approvals page
    // shows BOM requests under their BOM, so its "History (N)" counts only
    // these — counted here so the number is the real total, not "how many of
    // the newest 200 rows happened to be non-BOM".
    if (filters.regularOnly) where.bomListId = null;
    // `disposition` / `excludeDisposition` mirror the status pair. The
    // disposition column is overloaded (defaults like IN_USE live alongside
    // terminal marks like CONSUMED/EMBEDDED), so the Disposition page splits
    // its eligible-vs-history tables on this comma list server-side.
    if (filters.disposition) where.disposition = { in: splitCsv(filters.disposition) };
    else if (filters.excludeDisposition) {
      // NULL has to be spelled out. `notIn` becomes SQL `NOT IN (...)`, and
      // `NULL NOT IN (...)` is NULL, not true — so an unmarked row is dropped
      // by a filter that is only supposed to drop MARKED ones.
      //
      // Every request that has not been dispositioned has a NULL here, which
      // is exactly the set the Disposition page asks for, so the page listed
      // nothing at all: 168 eligible loans on the shelf and an empty desk,
      // with no way to mark any of them.
      // On AND, not OR. `createdByMe` further down also assigns `where.OR`,
      // and whichever ran second would silently replace the other — the same
      // reason the search filter in this function is already written this way.
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            { disposition: null },
            { disposition: { notIn: splitCsv(filters.excludeDisposition) } },
          ],
        },
      ];
    }
    if (filters.nature) where.nature = filters.nature;
    // The Returns desk's real question: "what is actually awaiting return?"
    //
    //   a return the holder has explicitly raised (any nature), OR
    //   a TEMPORARY loan that is still out (IN_USE / OVERDUE)
    //
    // A PERMANENT loan is long-term by design — a lab coat held for years —
    // so it is not chased on a schedule and does not belong in this queue.
    // The page used to ask for `status=IN_USE,OVERDUE,RETURN_REQUESTED` with no
    // nature condition, which in this data is 137 rows of which 134 are
    // PERMANENT: the clerk's only action on them is a return, and the headline
    // "Awaiting Return" tile counted all 137 as outstanding work.
    //
    // Expressing it server-side keeps one definition of "awaiting return" that
    // the page, its picker and any future badge all share, instead of three
    // client-side approximations. Pushed onto `where.AND` (like search/labId)
    // so it composes with the createdByMe OR-clause rather than clobbering it.
    // The two Issue Slips tabs, expressed server-side.
    //
    //   active  — still physically in hand and NOT yet handover-confirmed:
    //             what the clerk is working through.
    //   history — handover-confirmed, or finished with (returned / disposed /
    //             consumed / embedded).
    //
    // The page used to fetch `status=IN_USE,OVERDUE` for the first tab and then
    // an UNFILTERED list for the second, filtering both again in the browser.
    // While the org's total request count sat under the page cap the second
    // response was a strict superset of the first, so the page downloaded the
    // same rows twice: 383,759 bytes per load, 162,097 of them duplicated.
    // Splitting the predicate here means each tab fetches only its own rows.
    //
    // `issuedConfirmedAt IS NOT NULL` is why this can't be done with the
    // existing `status` filter: a handover-confirmed row keeps its IN_USE
    // status, so the two tabs are not separable by status alone.
    if (filters.issueSlip === 'active') {
      where.AND = [
        ...(where.AND ?? []),
        {
          issuedConfirmedAt: null,
          status: { in: [RequestStatus.IN_USE, RequestStatus.OVERDUE] },
        },
      ];
    } else if (filters.issueSlip === 'history') {
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            { issuedConfirmedAt: { not: null } },
            {
              status: {
                in: [
                  RequestStatus.RETURNED,
                  RequestStatus.DISPOSED,
                  RequestStatus.CONSUMED,
                  RequestStatus.EMBEDDED,
                ],
              },
            },
          ],
        },
      ];
    }

    if (filters.awaitingReturn) {
      where.AND = [
        ...(where.AND ?? []),
        {
          OR: [
            { status: RequestStatus.RETURN_REQUESTED },
            { nature: Nature.TEMPORARY, status: { in: [RequestStatus.IN_USE, RequestStatus.OVERDUE] } },
          ],
        },
      ];
    }
    narrowDepartmentFilter(where, filters.departmentId);
    // Used by the create-time duplicate guard: "do I already have an open
    // request for this exact item?" Composes with createdByMe + status below.
    if (filters.inventoryItemId) where.inventoryItemId = filters.inventoryItemId;
    // "Show me what's out in this room" — filtered on the HOLDER's current
    // room. Pushed onto `where.AND` rather than assigned to `where.createdBy`,
    // because the team-scope branch below also writes `createdBy` and a direct
    // assignment would clobber whichever ran second.
    if (filters.labId) {
      where.AND = [...(where.AND ?? []), { createdBy: { labId: filters.labId } }];
    }
    // Case-insensitive search across request serial, component name, and
    // requester name. Goes into `where.AND` (not `where.OR`) so it composes
    // with the createdByMe OR-clause below instead of clobbering it.
    const s = filters.search?.trim();
    if (s) {
      // `nature` is an enum, so it can't take a `contains`. Resolve the term
      // to an enum value first and only add the clause when it actually
      // matches — passing an arbitrary string straight to Prisma 500s.
      // Prefix matching means "temp" finds TEMPORARY.
      const upper = s.toUpperCase();
      const natureMatch = [Nature.TEMPORARY, Nature.PERMANENT].find(n => n.startsWith(upper));
      where.AND = [
        ...(where.AND ?? []),
        { OR: [
          { serialNo: { contains: s, mode: 'insensitive' } },
          // "req001" / "REQ 1" → REQ-001.
          { serialNo: { contains: normaliseSerialSearch(s), mode: 'insensitive' } },
          { inventoryItem: { name: { contains: s, mode: 'insensitive' } } },
          // The Inventory table's normalised search, so "0.1 uf" finds
          // "0.1uf/25v/0402" here as it does there.
          ...(searchTextWhere(s) ? [{ inventoryItem: searchTextWhere(s) }] : []),
          { createdBy: { name: { contains: s, mode: 'insensitive' } } },
          // The Disposition and Issue Slips pages show "Issued to".
          { issuedToName: { contains: s, mode: 'insensitive' } },
          // Department and purpose joined the search when their columns (and
          // the per-page filter dropdowns on them) came off the inventory
          // requests table. Search beats those dropdowns anyway: it spans the
          // whole set, where they only ever narrowed the visible page.
          { department: { name: { contains: s, mode: 'insensitive' } } },
          ...(natureMatch ? [{ nature: natureMatch }] : []),
        ] },
      ];
    }
    // Personal queue — self + RP. Used by the Approvals page so a user
    // (incl. managers) doesn't see dept colleagues' requests they have
    // no role in. A manager's TEAM requests live on Team Approvals.
    if (filters.createdByMe) {
      where.OR = [
        { createdById: currentUser.id },
        { responsiblePersons: { some: { userId: currentUser.id } } },
      ];
    }
    // Team Approvals page. Direct reports OR anyone in this manager's own
    // department and the departments nested under it — the same rule the
    // approve path enforces, so the page can't show a request the manager
    // would then be refused on (or hide one they're expected to action).
    if (filters.teamScope) {
      where.createdBy = await managerScopeUserWhere(this.prisma, currentUser);
    }

    // History views opt in via `includeDeleted` to surface soft-deleted
    // (user-withdrawn) requests, marked. A withdrawn request keeps its
    // pre-deletion status (PENDING/APPROVED), so it matches no terminal
    // history bucket on status alone — we OR the normal status bucket (live
    // rows only) with "any deleted row in the same scope". Assigning
    // `deletedAt` on the top-level where suppresses the global soft-delete
    // middleware's `deletedAt: null` injection (see PrismaService comment), so
    // the deleted branch can actually return rows. The two branches are
    // mutually exclusive (deletedAt null vs not-null) → no row double-counted.
    if (filters.includeDeleted) {
      const statusPart = where.status !== undefined ? { status: where.status } : {};
      delete where.status;
      where.deletedAt = undefined;
      where.AND = [
        ...(where.AND ?? []),
        { OR: [{ ...statusPart, deletedAt: null }, { deletedAt: { not: null } }] },
      ];
    }

    // Default + hard cap to prevent unbounded reads.
    const take = Math.min(filters.take || 200, 500);
    const skip = filters.skip || 0;

    const [items, total] = await Promise.all([
      this.prisma.componentRequest.findMany({
        where,
        // Explicit `select` (not `include`) so the list row carries ONLY the
        // fields its 9 consumers actually render. `include` was dumping every
        // scalar — updatedAt, deletedAt, the approvedBy{name,email} join,
        // raw FK ids, etc. — none of which any list/modal reads. Verified
        // per-field against every consumer before trimming; `approvedAt` and
        // `rejectionReason` are kept because the Approvals history modal reads
        // them. Add a field back here (and only here) if a new consumer needs it.
        select: {
          id: true,
          serialNo: true,
          status: true,
          nature: true,
          durationValue: true,
          durationUnit: true,
          qtyRequested: true,
          qtyIssued: true,
          qtyShortfall: true,
          createdAt: true,
          dueDate: true,
          issuedAt: true,
          issuedToName: true,
          issuedConfirmedAt: true,
          approvedAt: true,
          // What the holder said about the item when they asked to return it.
          // The returns desk reads this queue, and it has to know whether it is
          // about to take back something working or something broken BEFORE it
          // opens the confirm dialog.
          returnCondition: true,
          disposition: true,
          dispositionDate: true,
          dispositionNotes: true,
          rejectionReason: true,
          createdById: true,
          backorderIndentId: true,
          bomListId: true,
          // containerName + trayNumber ride along so the inventory clerk's queue
          // can show where to physically pick the item from, without opening
          // each request. Rack address is deliberately not included — the clerk
          // asked for container and tray only.
          inventoryItem: { select: { id: true, name: true, category: true, unit: true, stock: true, departmentId: true, containerName: true, trayNumber: true } },
          department: { select: { id: true, name: true } },
          // `lab` rides along on the holder so the Lab Items view can show
          // which room an issued item is physically sitting in. This is the
          // holder's CURRENT room on purpose: if they move desks, the thing
          // in their hands moves with them, which is what a stock-take needs.
          // (The request slip shows the room it was issued to instead — a
          // historical fact, stamped on the request itself.)
          createdBy: { select: { name: true, lab: { select: { id: true, name: true } } } },
          // Presence of a mime is how the UI knows there's an attachment to
          // show; the path itself is never sent to the client — the file is
          // served through the auth-gated GET, not linked directly.
          attachmentMime: true,
          // Project + the request's OWN room (the creation-time snapshot, not
          // the requester's current one) — both rendered on the detail slip.
          project: { select: { id: true, name: true } },
          lab: { select: { id: true, name: true } },
          responsiblePersons: { select: { userId: true, user: { select: { name: true } } } },
          // Source BOM (when this request was spawned from a BOM submission).
          // Drives the "from BOM-XXX" chip on the requester's IP/Requests
          // page and the grouping header on the inventory clerk's queue.
          bomList: { select: { id: true, serialNo: true, name: true } },
          // Only history views (includeDeleted) read this — keep active lists lean.
          ...(filters.includeDeleted ? { deletedAt: true } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.componentRequest.count({ where }),
    ]);

    // The select above pulls the project as a nested object, not as a bare
    // `projectId` column, so read the id from whichever is actually there.
    // Reading only `row.projectId` silently treated every request as having
    // no project, which handed each one the unallotted pool alone — the
    // reservation worked, and every project was locked out of its own stock.
    const projectOf = (r: any): string | null => r.projectId ?? r.project?.id ?? null;

    // What each request may actually draw on: its project's allotment plus
    // the unallotted pool, never another project's reservation. The clerk's
    // queue has to show this rather than raw stock — a shelf of 100 with 60
    // reserved for Watch offers a Phone request 40, and a screen that says
    // 100 is inviting an issue the server will refuse.
    const pools = await this.allocation.poolsForMany(
      this.prisma,
      items
        .filter((r: any) => r.inventoryItem?.id)
        .map((r: any) => ({ itemId: r.inventoryItem.id, projectId: projectOf(r) })),
    );
    for (const row of items as any[]) {
      if (!row.inventoryItem?.id) continue;
      const p = pools.get(this.allocation.poolsKey(row.inventoryItem.id, projectOf(row)));
      if (p) row.availableToRequest = { ...p };
    }

    // Who asked for each pending return, and when. A request can have several
    // responsible people, and any of them may start the return, so the raiser
    // shown as "held by" is not necessarily who asked — the Returns desk saw
    // REQ-016 as Dishant's when dhilipraj had asked (28 Oct). One query for the
    // page, latest ask per request.
    const asking = (items as any[]).filter((r) => r.status === RequestStatus.RETURN_REQUESTED).map((r) => r.id);
    if (asking.length) {
      const asks = await this.prisma.approvalHistory.findMany({
        where: { entityType: 'REQUEST', action: 'RETURN_REQUESTED', entityId: { in: asking } },
        orderBy: { createdAt: 'desc' },
        select: { entityId: true, createdAt: true, performedBy: { select: { name: true } } },
      });
      const latest = new Map<string, { at: Date; byName: string | null }>();
      for (const a of asks) if (!latest.has(a.entityId)) latest.set(a.entityId, { at: a.createdAt, byName: a.performedBy?.name ?? null });
      for (const row of items as any[]) {
        const ask = latest.get(row.id);
        if (ask) row.returnRequest = ask;
      }
    }

    return { items, total };
  }

  /**
   * Sidebar badge counts — integers only. Replaces the old pattern where the
   * sidebar fetched the WHOLE scoped `/requests` list AND `/requests/
   * team-approvals` (up to 200 rows each) just to compute 4 `.filter().length`
   * badges on mount + window-focus + every 30s.
   *
   * The scoped counts reuse the exact `buildDepartmentScope` findAll uses,
   * so each badge equals the count of rows the caller could actually page to.
   * `pendingTeamApprovals` replicates `listTeamApprovals`' report scope
   * (ManagerUser where managerId = caller) + status=PENDING — naturally 0 for
   * anyone with no direct reports, matching that endpoint's behaviour.
   * `pendingReturns` (RETURN_REQUESTED) badges the inventory Returns desk.
   */
  async getBadgeCounts(currentUser: AuthenticatedUser) {
    const scope = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB],
    });
    // The "not yet issued" bucket the I/P Requests page badges — everything
    // still in the approve→issue pipeline.
    const NOT_ISSUED: RequestStatus[] = [
      RequestStatus.PENDING, RequestStatus.APPROVED, RequestStatus.YET_TO_ISSUE,
    ];
    // Team Approvals badge — same team as the page (managerScopeUserWhere).
    // Only a manager has a team; anyone else's badge is 0.
    const teamScope = currentUser.role === UserRole.MANAGER || currentUser.role === UserRole.FINANCE
      ? await managerScopeUserWhere(this.prisma, currentUser)
      : null;
    const [pendingInventoryRequests, openIssueSlips, pendingRequestApprovals, pendingTeamApprovals, pendingReturns, pendingTeamIndentApprovals] =
      await Promise.all([
        this.prisma.componentRequest.count({ where: { ...scope, status: { in: NOT_ISSUED } } }),
        // Issue Slips badge — must match the page's active set, which is
        // (IN_USE OR OVERDUE) AND not-yet-confirmed. OVERDUE is just IN_USE past
        // its due date (the cron flips it), and those rows still show on the page
        // needing the "Issued" confirm action — so counting only IN_USE
        // undercounted every overdue-unconfirmed slip (the exact rows that
        // should light the dot).
        this.prisma.componentRequest.count({ where: { ...scope, status: { in: [RequestStatus.IN_USE, RequestStatus.OVERDUE] }, issuedConfirmedAt: null } }),
        this.prisma.componentRequest.count({ where: { ...scope, status: RequestStatus.PENDING } }),
        teamScope === null
          ? Promise.resolve(0)
          : this.prisma.componentRequest.count({ where: { createdBy: teamScope, status: RequestStatus.PENDING } }),
        // Returns desk: a borrower has asked to hand an item back and inventory
        // must CONFIRM the physical return (the orange "Confirm Return" CTA).
        // Same dept scope as the rest — inventory is global so this is the
        // org-wide RETURN_REQUESTED count, which is exactly what /inventory/returns
        // surfaces as actionable. Badges the Returns nav item.
        this.prisma.componentRequest.count({ where: { ...scope, status: RequestStatus.RETURN_REQUESTED } }),
        // Team indents waiting for this manager's signature — the rows Team
        // Approvals offers Approve on (status PENDING, manager stage open and
        // not skipped). The dot used to count requests and BOMs only, so a
        // manager with three indents waiting on them saw nothing (prod, 26 Oct).
        teamScope === null
          ? Promise.resolve(0)
          : this.prisma.indent.count({ where: {
              createdBy: teamScope, status: 'PENDING', managerApprovalStatus: 'PENDING', managerApprovalSkipped: false,
            } }),
      ]);
    return { pendingInventoryRequests, openIssueSlips, pendingRequestApprovals, pendingTeamApprovals, pendingReturns, pendingTeamIndentApprovals };
  }

  /**
   * Lists requests that a MANAGER (in the admin's scope) has approved or
   * rejected. Used by the admin's "Team Approvals" page to audit managers'
   * decisions in one place. Scoping rules:
   *   - SUPER_ADMIN: all manager-acted requests, any department.
   *   - ADMIN: only requests in their administered departments AND only those
   *     where the approver is a MANAGER (we don't surface admin-on-admin or
   *     SUPER_ADMIN-approved rows here — those belong on the regular history).
   */
  async listManagerApprovals(
    currentUser: AuthenticatedUser,
    filters: { status?: RequestStatus; managerId?: string },
  ) {
    const where: any = {};
    if (currentUser.role === UserRole.ADMIN) {
      const adminDeptIds = getAdminDepartmentIds(currentUser) ?? [];
      if (adminDeptIds.length === 0) return { items: [], total: 0 };
      where.departmentId = { in: adminDeptIds };
      // Admin's Team Approvals audit = two things in their dept(s):
      //   1. ad-hoc requests a MANAGER decided (the original "audit my
      //      managers' calls" purpose), AND
      //   2. EVERY BOM-bound request, regardless of who approved the BOM —
      //      so a BOM the admin (or a super-admin) signed off still surfaces
      //      as a dept slip. Without arm #2, an admin-approved BOM's spawned
      //      requests (approver role = ADMIN, not MANAGER) were filtered out
      //      and the BOM vanished from the admin's page entirely.
      // The frontend's slip grouping routes the BOM-bound rows into the BOM
      // Slips section; arm #1's ad-hoc rows stay in the flat table.
      where.OR = [
        { approvedBy: { role: UserRole.MANAGER } },
        { bomListId: { not: null } },
      ];
    } else if (currentUser.role === UserRole.SUPER_ADMIN) {
      // Defensive — super-admin uses /all-approvals; if it ever lands here,
      // keep the historical "manager-decided" semantics.
      where.approvedBy = { role: UserRole.MANAGER };
    } else {
      // Defensive — controller already gates, but keep the rule explicit here too.
      return { items: [], total: 0 };
    }
    if (filters.status) where.status = filters.status;
    if (filters.managerId) where.approvedById = filters.managerId;

    const items = await this.prisma.componentRequest.findMany({
      where,
      // `select` (not `include`): the TeamApprovals audit table is the sole
      // consumer and reads only the scalars below + the named relation
      // fields. Dropped vs the old `include`: every other ComponentRequest
      // scalar, the unread relation `id`/`email` fields, and the
      // `responsiblePersons` relation (never read on this audit view).
      select: {
        id: true,
        serialNo: true,
        status: true,
        qtyRequested: true,
        rejectionReason: true,
        approvedAt: true,
        createdAt: true,
        bomListId: true,
        inventoryItem: { select: { name: true, unit: true } },
        department: { select: { name: true } },
        createdBy: { select: { name: true } },
        approvedBy: { select: { name: true, role: true } },
        // BOM back-ref — lets the frontend group rows under the source BOM
        // slip on the team-approvals audit view, matching the grouping
        // already in place on the manager's own approvals page.
        bomList: { select: { serialNo: true, name: true } },
        project: { select: { name: true } },
      },
      orderBy: { approvedAt: 'desc' },
      take: 1000, // was 200, which silently cut older team rows from the audit view
    });

    return { items, total: items.length };
  }

  /**
   * Manager-facing audit view of their team's component-request activity.
   * Mirrors `listManagerApprovals` (which is the ADMIN-facing audit of
   * manager decisions) but flips the lens:
   *
   *   - ADMIN audit: "every request a manager in my dept acted on"
   *   - MANAGER audit: "every request a USER on my team has raised"
   *
   * Scope: requests raised by the manager's team — reports plus their
   * department (managerScopeUserWhere), the same people the approve path
   * lets them act on. SUPER_ADMIN can pass a `managerId` to scope to any
   * manager's team.
   */
  async listTeamApprovals(
    currentUser: AuthenticatedUser,
    filters: { status?: RequestStatus; managerId?: string },
  ) {
    // Resolve which manager's team we're viewing.
    let managerId = currentUser.id;
    if (currentUser.role === UserRole.SUPER_ADMIN && filters.managerId) {
      managerId = filters.managerId;
    } else if (currentUser.role !== UserRole.MANAGER && currentUser.role !== UserRole.FINANCE && currentUser.role !== UserRole.SUPER_ADMIN) {
      // Defensive — controller gates this too.
      return { items: [], total: 0 };
    }

    const manager = managerId === currentUser.id
      ? currentUser
      : await this.prisma.user.findUnique({ where: { id: managerId }, select: { id: true, departmentId: true, role: true } });
    if (!manager) return { items: [], total: 0 };

    const where: any = { createdBy: await managerScopeUserWhere(this.prisma, manager) };
    if (filters.status) where.status = filters.status;

    const items = await this.prisma.componentRequest.findMany({
      where,
      // `select` (not `include`): same minimal projection as
      // listManagerApprovals — TeamApprovals is the sole consumer and reads
      // only these scalars + named relation fields. Dropped: every other
      // scalar, relation `id`/`email`, and `responsiblePersons`.
      select: {
        id: true,
        serialNo: true,
        status: true,
        qtyRequested: true,
        rejectionReason: true,
        approvedAt: true,
        createdAt: true,
        bomListId: true,
        inventoryItem: { select: { name: true, unit: true } },
        department: { select: { name: true } },
        createdBy: { select: { name: true } },
        approvedBy: { select: { name: true, role: true } },
        bomList: { select: { serialNo: true, name: true } },
        project: { select: { name: true } },
      },
      // Sort by most-recent-activity — decided rows first by decision time,
      // pending rows by creation time. Falling back to createdAt covers both.
      orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
      take: 1000, // was 200, which silently cut older team rows from the audit view
    });
    return { items, total: items.length };
  }

  /**
   * SUPER_ADMIN-only audit: every component request that's been acted on
   * by anyone, anywhere in the org. Unlike `listManagerApprovals` (which
   * filters to MANAGER-only approvers in the admin's dept scope), this
   * one returns rows decided by managers, admins, and super-admins alike,
   * across every department.
   *
   * Includes PENDING rows too so the super-admin sees what's still
   * outstanding. The frontend groups by approver-role for the summary
   * card and offers per-column filters for everything else.
   */
  async listAllApprovals(
    currentUser: AuthenticatedUser,
    filters: { status?: RequestStatus; approverId?: string; departmentId?: string },
  ) {
    if (currentUser.role !== UserRole.SUPER_ADMIN) {
      return { items: [], total: 0 };
    }
    const where: any = {};
    if (filters.status) where.status = filters.status;
    if (filters.approverId) where.approvedById = filters.approverId;
    // Direct assignment is correct HERE, unlike the scoped list endpoints which
    // must use narrowDepartmentFilter: this method returns early for anyone who
    // isn't SUPER_ADMIN, and `where` carries no buildDepartmentScope seed, so
    // there is no scope for the filter to overwrite. A super-admin filtering the
    // org-wide audit by department is the intended behaviour.
    if (filters.departmentId) where.departmentId = filters.departmentId;

    const items = await this.prisma.componentRequest.findMany({
      where,
      // `select` (not `include`): same minimal projection as the other two
      // audit endpoints. The super-admin lens additionally reads
      // approvedBy.role (Role column + by-role summary) — kept below. The
      // old include also carried createdBy.role + relation email/id and
      // `responsiblePersons`, none of which this view reads — dropped.
      select: {
        id: true,
        serialNo: true,
        status: true,
        qtyRequested: true,
        rejectionReason: true,
        approvedAt: true,
        createdAt: true,
        bomListId: true,
        inventoryItem: { select: { name: true, unit: true } },
        department: { select: { name: true } },
        createdBy: { select: { name: true } },
        approvedBy: { select: { name: true, role: true } },
        bomList: { select: { serialNo: true, name: true } },
        project: { select: { name: true } },
      },
      // Decided rows first (most recent decision), then pending rows by
      // creation time. Same sort as the other audit endpoints so the
      // super-admin's mental model is consistent across views.
      orderBy: [{ approvedAt: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    });
    return { items, total: items.length };
  }

  /**
   * Visibility gate shared by the single-request detail + timeline reads.
   * A caller may see a request if ANY of these hold:
   *   - it's in their department scope (same `buildDepartmentScope` findAll
   *     uses — global roles get `{}` → matches everything)
   *   - they created it
   *   - they're a responsible person on it
   *   - they directly manage the requester (the Team Approvals lens)
   * Returns the row's minimal scope fields, or throws 404. The 404 shape is
   * identical for "missing" and "out of scope" so request IDs can't be probed.
   */
  private async assertRequestVisible(currentUser: AuthenticatedUser, id: string) {
    const row = await this.prisma.componentRequest.findUnique({
      where: { id },
      select: {
        id: true,
        departmentId: true,
        createdById: true,
        responsiblePersons: { select: { userId: true } },
        createdBy: { select: { managers: { select: { managerId: true } } } },
      },
    });
    if (!row) throw new NotFoundException('Request not found');

    // Department visibility — identical to findAll's scope, so a caller sees
    // exactly the requests they could page to. Evaluated in JS rather than as
    // a Prisma `OR` member: buildDepartmentScope returns `{}` for global roles
    // (SUPER_ADMIN/PROCUREMENT/INVENTORY/LAB), and Prisma treats an empty
    // object inside an `OR` array as match-NOTHING — which silently 404'd
    // global roles. Mirrors the proven assertCanAccessIndent approach.
    const scope: any = buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB],
    });
    const seesAllDepts = Object.keys(scope).length === 0; // `{}` → no dept filter
    let inDeptScope = seesAllDepts;
    if (!seesAllDepts && scope.departmentId !== undefined) {
      const d = scope.departmentId;
      inDeptScope =
        typeof d === 'string'
          ? row.departmentId === d
          : Array.isArray(d?.in)
            ? d.in.includes(row.departmentId)
            : false;
    }

    const isSelf = row.createdById === currentUser.id;
    const isResponsible = row.responsiblePersons.some((rp) => rp.userId === currentUser.id);
    const managesCreator = (row.createdBy?.managers ?? []).some(
      (m) => m.managerId === currentUser.id,
    );

    if (!inDeptScope && !isSelf && !isResponsible && !managesCreator) {
      // 404 (not 403) so out-of-scope request IDs can't be probed.
      throw new NotFoundException('Request not found');
    }
    return row;
  }

  /**
   * Full single-request detail for the View modal. Visibility-scoped via
   * `assertRequestVisible`. Returns ONLY the fields the modal renders —
   * item/qty/nature/duration/status/requester/approver/issuer/dept/project/
   * responsibles/issued+shortfall/due/return/disposition/rejection/BOM/
   * back-order + the extension-request history (extension actions log under
   * entityType 'EXTENSION', so they surface HERE rather than in the timeline).
   */
  async getRequestDetail(currentUser: AuthenticatedUser, id: string) {
    await this.assertRequestVisible(currentUser, id);
    return this.prisma.componentRequest.findUnique({
      where: { id },
      select: {
        id: true,
        serialNo: true,
        status: true,
        nature: true,
        durationValue: true,
        durationUnit: true,
        qtyRequested: true,
        qtyIssued: true,
        qtyShortfall: true,
        createdAt: true,
        approvedAt: true,
        dueDate: true,
        issuedAt: true,
        issuedToName: true,
        issuedConfirmedAt: true,
        returnedAt: true,
        // The condition the HOLDER declared when starting the return. The slip
        // shows it beside ReturnRecord.condition (the clerk's finding) — an
        // explicit select drops any column not named here, so a new field is
        // invisible to the modal until it is added in both places.
        returnCondition: true,
        disposition: true,
        dispositionDate: true,
        dispositionNotes: true,
        rejectionReason: true,
        inventoryItem: { select: { id: true, name: true, category: true, unit: true } },
        department: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } },
        createdBy: { select: { id: true, name: true, email: true, role: true } },
        approvedBy: { select: { id: true, name: true, role: true } },
        issuedBy: { select: { id: true, name: true, role: true } },
        responsiblePersons: { select: { userId: true, user: { select: { name: true } } } },
        bomList: { select: { id: true, serialNo: true, name: true } },
        backorderIndent: { select: { id: true, serialNo: true, status: true } },
        returnRecord: { select: { returnedDate: true, condition: true, notes: true } },
        extensionRequests: {
          orderBy: { createdAt: 'desc' },
          select: {
            id: true,
            newNature: true,
            newDurationValue: true,
            newDurationUnit: true,
            reason: true,
            status: true,
            createdAt: true,
            approvedBy: { select: { name: true, role: true } },
          },
        },
      },
    });
  }

  /**
   * Attach one image/video to a request, or replace what's there.
   *
   * Owner-only. The attachment is the requester's own evidence of what they
   * mean, so letting a third party swap it would undermine the point of
   * having it. Allowed at any status: a photo of a part that arrived damaged
   * is most useful AFTER the thing was issued.
   *
   * Returns the previous path so the caller can delete the orphaned file —
   * replacing an attachment otherwise leaves the old bytes on the volume
   * forever.
   */
  async setAttachment(
    currentUser: AuthenticatedUser,
    id: string,
    file: { path: string; mime: string },
  ): Promise<{ previousPath: string | null }> {
    const req = await this.prisma.componentRequest.findUnique({
      where: { id },
      select: { id: true, createdById: true, attachmentPath: true },
    });
    if (!req) throw new NotFoundException('Request not found.');
    if (req.createdById !== currentUser.id) {
      throw new ForbiddenException('You can only attach an image to a request you raised.');
    }
    await this.prisma.componentRequest.update({
      where: { id },
      data: { attachmentPath: file.path, attachmentMime: file.mime },
    });
    return { previousPath: req.attachmentPath ?? null };
  }

  /**
   * Path + mime for streaming an attachment back, gated by the same
   * visibility rule as the request itself — so whoever can see the request
   * can see its photo, and nobody else.
   */
  async getAttachment(currentUser: AuthenticatedUser, id: string) {
    await this.assertRequestVisible(currentUser, id);
    const row = await this.prisma.componentRequest.findUnique({
      where: { id },
      select: { attachmentPath: true, attachmentMime: true },
    });
    if (!row?.attachmentPath) throw new NotFoundException('No attachment on this request.');
    return row;
  }

  /**
   * Tell the requester (and whoever is accountable) that the clerk corrected
   * the nature of their request.
   *
   * They raised it, so a silent change to whether they owe the item back is
   * the kind of thing that surfaces later as an argument. The message says who
   * changed it and what it means for them, not just the new value.
   */
  private async announceNatureChange(
    currentUser: AuthenticatedUser,
    req: { id: string; serialNo: string; createdById: string; nature: Nature; inventoryItemId: string },
    newNature: Nature,
    note: string | null,
  ) {
    const item = await this.prisma.inventoryItem.findUnique({
      where: { id: req.inventoryItemId },
      select: { name: true },
    });
    const from = req.nature === Nature.TEMPORARY ? 'Temporary' : 'Permanent';
    const to = newNature === Nature.TEMPORARY ? 'Temporary' : 'Permanent';

    // Requester plus the accountable people — they carry the return
    // obligation too. The clerk who made the change is skipped.
    const rps = await this.prisma.requestResponsiblePerson.findMany({
      where: { requestId: req.id },
      select: { userId: true },
    });
    const targets = [...new Set([req.createdById, ...rps.map(r => r.userId)])]
      .filter(uid => uid !== currentUser.id);
    if (targets.length === 0) return;

    await this.notifications.createManyNotifications(
      targets.map(userId => ({
        userId,
        type: 'INFO' as const,
        title: `${req.serialNo} changed to ${to}`,
        message: `${currentUser.name} changed ${item?.name ?? 'the item'} from ${from} to ${to}.${note ? ' ' + note : ''}`,
        relatedEntityId: req.id,
        relatedEntityType: 'COMPONENT_REQUEST',
      })),
    );

    await this.approvalHistory.logAction(
      this.prisma, 'REQUEST', req.id, 'NATURE_CHANGED', currentUser.id,
      `${from} → ${to}`,
    );
  }

  /**
   * Approval/status timeline for the Track modal — every ApprovalHistory row
   * logged against this request (entityType 'REQUEST'), oldest first, with
   * the performer's name + role. Actions: CREATED/AUTO_APPROVED, APPROVED,
   * REJECTED, QUEUED/PARTIAL_ISSUED/ISSUED, RETURN_REQUESTED, RETURNED,
   * BACKORDER_CLAIMED, DISPOSITION_*. Same visibility gate as the detail read.
   */
  async getRequestTimeline(currentUser: AuthenticatedUser, id: string) {
    await this.assertRequestVisible(currentUser, id);
    return this.prisma.approvalHistory.findMany({
      where: { entityType: 'REQUEST', entityId: id },
      orderBy: { createdAt: 'asc' },
      include: { performedBy: { select: { id: true, name: true, role: true } } },
    });
  }

  /**
   * Updates editable fields on a request.
   * Department-scoped: ADMIN/MANAGER can only update requests in their dept(s).
   * Global roles (SUPER_ADMIN/INVENTORY/PROCUREMENT) can update any.
   */
  async updateRequest(currentUser: AuthenticatedUser, id: string, body: any) {
    const req = await this.prisma.componentRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');

    const GLOBAL: string[] = [UserRole.SUPER_ADMIN, UserRole.INVENTORY, UserRole.PROCUREMENT];
    if (!GLOBAL.includes(currentUser.role)) {
      const adminDeptIds = getAdminDepartmentIds(currentUser) ?? [];
      const inAdminScope = adminDeptIds.includes(req.departmentId);
      const inOwnDept = currentUser.departmentId === req.departmentId;
      if (!inAdminScope && !inOwnDept) {
        throw new ForbiddenException('You do not have access to update this request.');
      }
    }

    const allowedFields: Record<string, boolean> = {
      issuedToName: true,
      issuedAt: true,
      issuedConfirmedAt: true,
      qtyIssued: true,
      nature: true,
      departmentId: true,
    };

    const data: any = {};
    for (const key of Object.keys(body)) {
      if (allowedFields[key]) {
        data[key] = body[key];
      }
    }
    // Moving a request to another department is raising it there — same rule
    // as creating one (see raiseScopeProblem).
    if (data.departmentId !== undefined && data.departmentId !== req.departmentId) {
      const deptProblem = raiseScopeProblem(currentUser as any, data.departmentId);
      if (deptProblem) throw new ForbiddenException(deptProblem);
    }

    // ---- Nature change: fix up the return obligation that hangs off it ----
    //
    // `nature` was already editable here, but nothing touched `dueDate`, and
    // dueDate is what the overdue sweep reads (status IN_USE and dueDate <
    // today). So an item wrongly raised as TEMPORARY and then corrected to
    // PERMANENT kept its old due date, kept getting flipped to OVERDUE, and
    // kept nagging the requester to return it — daily, forever. A lab coat is
    // the real example: it's issued for the length of someone's employment,
    // so it belongs on PERMANENT, but a mistaken TEMPORARY parked it in the
    // return queue for years.
    const natureChanging = data.nature !== undefined && data.nature !== req.nature;
    let natureNote: string | null = null;

    if (natureChanging) {
      if (data.nature === Nature.PERMANENT) {
        // No return expected, so no due date — this is what actually gets the
        // item out of the return queue.
        data.dueDate = null;
        // OVERDUE only means "past its return date". Once nothing is owed
        // back, the status is a lie; wind it back to IN_USE.
        if (req.status === RequestStatus.OVERDUE) {
          data.status = RequestStatus.IN_USE;
        }
        natureNote = 'It no longer needs to be returned.';
      } else {
        // TEMPORARY without a due date can never go overdue and never gets
        // chased — silently broken. Demand the duration rather than write a
        // row that looks fine and isn't.
        const value = body.durationValue ?? req.durationValue;
        const unit = body.durationUnit ?? req.durationUnit;
        if (!value || Number(value) <= 0) {
          throw new BadRequestException(
            'Switching to Temporary needs a return period — send durationValue and durationUnit.',
          );
        }
        data.durationValue = Number(value);
        data.durationUnit = unit;
        // Counted from now, not from the original issue date: the clerk is
        // setting the return window as of this correction.
        data.dueDate = this.computeDueDate(new Date(), Number(value), unit);
        natureNote = `It's now due back on ${fmtDateIST(data.dueDate)}.`;
      }
    }

    // Handle itemName — update the related inventory item's name.
    // Dept scope check: the request might be against a SHARED item (e.g.
    // org-wide USB cables) owned by another department. Without the
    // ownership check below, dept A's request edit could rename dept B's
    // canonical inventory row — every other dept then sees the rename
    // in their views too. The check mirrors how
    // `inventory.service.update` gates renames: ADMIN of the inv item's
    // dept (or a global role) only.
    if (body.itemName && req.inventoryItemId) {
      const invItem = await this.prisma.inventoryItem.findUnique({
        where: { id: req.inventoryItemId },
        select: { departmentId: true },
      });
      const GLOBAL: string[] = [UserRole.SUPER_ADMIN, UserRole.INVENTORY, UserRole.PROCUREMENT];
      const isGlobal = GLOBAL.includes(currentUser.role);
      const adminDepts = getAdminDepartmentIds(currentUser);
      const inAdminScope = invItem?.departmentId && adminDepts?.includes(invItem.departmentId);
      if (!isGlobal && !inAdminScope) {
        throw new ForbiddenException(
          'You can only rename inventory items in departments you administer. Ask the owning dept admin (or inventory) to rename.',
        );
      }
      await this.prisma.inventoryItem.update({
        where: { id: req.inventoryItemId },
        data: { name: body.itemName },
      });
    }

    if (Object.keys(data).length === 0) {
      // Still return fresh data if only itemName was updated
      return this.prisma.componentRequest.findUnique({
        where: { id },
        include: { inventoryItem: true },
      });
    }

    // qtyIssued is special — it represents a physical quantity that left
    // inventory. If we just updated the column and walked away, stock + ledger
    // would silently drift. Compute the delta vs the prior value, atomically
    // adjust inventory stock, and log an ADJUSTMENT event so the change is
    // auditable. Only the clerk-tier roles can do this (others would have
    // been rejected by the scope check above anyway).
    const adjustQtyIssued = data.qtyIssued !== undefined;
    if (adjustQtyIssued) {
      const newQty = Number(data.qtyIssued);
      const oldQty = Number(req.qtyIssued ?? 0);
      // Only a loan that is actually out can have its issued quantity
      // corrected. With no status check this moved stock on a PENDING request
      // (an issue with no approval), on a RETURNED one (setting 0 handed the
      // returned stock back a second time), and alongside a back-order still
      // to be claimed.
      if (Number(newQty) !== oldQty && !['IN_USE', 'OVERDUE'].includes(req.status)) {
        throw new BadRequestException(
          `The issued quantity can only be corrected while the item is out (In use / Overdue). This request is ${req.status.replace(/_/g, ' ').toLowerCase()}.`,
        );
      }
      if (!Number.isFinite(newQty) || newQty < 0) {
        throw new BadRequestException('Issued quantity must be a non-negative number.');
      }
      const qtyRequested = Number(req.qtyRequested);
      // When the clerk hands over LESS than was requested, the requester and
      // their manager must be told *why* — a silent shortfall (100 requested,
      // 50 issued, nobody notified) is exactly the gap this closes. The reason
      // is mandatory only for a shortfall; correcting up to (or beyond) the
      // requested amount needs no justification. `issueReason` rides in on the
      // request body but is NOT an allowed column, so it never reaches Prisma.
      const isShortfall = newQty < qtyRequested;
      const reason = typeof body.issueReason === 'string' ? body.issueReason.trim() : '';
      if (isShortfall && !reason) {
        throw new BadRequestException('A reason is required when the issued quantity is less than the requested quantity.');
      }
      const delta = newQty - oldQty;
      // No quantity change → no stock impact, just update the row.
      if (delta === 0 || !req.inventoryItemId) {
        const updated = await this.prisma.componentRequest.update({ where: { id }, data });
        if (natureChanging) {
          await this.announceNatureChange(currentUser, req, data.nature, natureNote);
        }
        return updated;
      }
      const txResult = await this.prisma.$transaction(async (tx) => {
        // Atomic stock claim. updateMany guards against negative stock when
        // the clerk is raising qtyIssued — without this, two concurrent
        // edits or a too-large bump could leave stock < 0. When lowering
        // qtyIssued (delta < 0), we always have headroom so the guard is
        // a no-op.
        // Running total of how much of this request's issued stock came off
        // the project's own allotment, so a later return puts each half back
        // where it came from.
        let fromAllotment = Number(req.qtyFromAllotment ?? 0);
        if (delta > 0) {
          // Raising qtyIssued issues more stock, so it draws on the same
          // buckets as the original issue: the project's tag first, the
          // unallotted pool for whatever the tag no longer covers.
          fromAllotment += await this.allocation.consume(
            tx, req.inventoryItemId!, req.projectId ?? null, delta, {
              itemName: (req as any).inventoryItem?.name, unit: (req as any).inventoryItem?.unit,
              projectName: (req as any).project?.name,
            });
          // `deletedAt: undefined` on this and the reads below: the item may
          // have been archived while this loan was out (archive leaves issued
          // requests open), and the soft-delete filter would otherwise hide
          // it — raising then claimed "only 0 in stock", and lowering wrote
          // no event and no status. The loan is still real; so is its item.
          const claim = await tx.inventoryItem.updateMany({
            where: { id: req.inventoryItemId!, stock: { gte: delta }, deletedAt: undefined },
            // Mirror the issue path (issueRequestInTx): stock leaving inventory
            // also bumps the item's cumulative `totalIssued` counter. Omitting
            // this was the "change not reflected in the inventory items" bug —
            // stock moved but the issued tally on the item stayed stale.
            data: { stock: { decrement: delta }, totalIssued: { increment: delta } },
          });
          if (claim.count === 0) {
            const fresh = await tx.inventoryItem.findUnique({
              where: { id: req.inventoryItemId!, deletedAt: undefined },
              select: { stock: true, unit: true, name: true },
            });
            throw new BadRequestException(
              `Cannot raise issued qty by ${delta} — only ${fresh?.stock ?? 0} ${fresh?.unit || ''} of "${fresh?.name || 'this item'}" in stock.`,
            );
          }
        } else {
          // delta < 0 → return stock AND wind back the cumulative issued tally
          // by the same amount so `totalIssued` stays consistent with stock.
          await tx.inventoryItem.update({
            where: { id: req.inventoryItemId! },
            data: { stock: { increment: Math.abs(delta) }, totalIssued: { decrement: Math.abs(delta) } },
          });
          // Lowering qtyIssued hands stock back, so it must go back to the
          // buckets it was taken from — the tag gets back only what came off
          // it, and the remainder falls into the unallotted pool. Putting all
          // of it on the tag would quietly grow the reservation.
          const giveBack = Math.abs(delta);
          const toTag = Math.min(giveBack, fromAllotment);
          await this.allocation.release(tx, req.inventoryItemId!, req.projectId ?? null, giveBack, toTag);
          fromAllotment -= toTag;
        }
        data.qtyFromAllotment = fromAllotment;
        // Status pip recompute (LOW_STOCK / OUT_OF_STOCK / AVAILABLE). Pull the
        // item name + unit here too for the audit note and notifications.
        const after = await tx.inventoryItem.findUnique({
          where: { id: req.inventoryItemId!, deletedAt: undefined },
          select: { stock: true, name: true, unit: true },
        });
        const itemName = after?.name || 'the item';
        const unit = after?.unit || '';
        if (after) {
          await tx.inventoryItem.update({
            where: { id: req.inventoryItemId! },
            data: { status: computeStockStatus(Number(after.stock)) },
          });
          await this.inventoryEventService.logEvent(tx, {
            inventoryItemId: req.inventoryItemId!,
            eventType: InventoryEventType.ADJUSTMENT,
            // Sign matches stock movement direction: +delta means stock left
            // inventory (negative event change), -delta means stock returned.
            quantityChange: -delta,
            stockAfter: Number(after.stock),
            performedById: currentUser.id,
            componentRequestId: id,
            notes: `Issued qty for ${req.serialNo} corrected ${oldQty} → ${newQty} by ${currentUser.name}.${reason ? ` Reason: ${reason}` : ''}`,
          });
        }
        // Conditional on what was read before the transaction: two edits at
        // once both computed their delta from the same old value, and both
        // moved stock. The second now finds the row changed and rolls back.
        const claimed = await tx.componentRequest.updateMany({
          where: { id, status: req.status, qtyIssued: req.qtyIssued },
          data,
        });
        if (claimed.count !== 1) {
          throw new BadRequestException('This request changed while you were editing it — reload and try again.');
        }
        const updated = await tx.componentRequest.findUniqueOrThrow({ where: { id } });

        // Notify the requester of the corrected count — closes the "change not
        // reflected in the user notification" gap. Old → new is always spelled
        // out so they can reconcile against what they asked for.
        await this.notifications.createNotification({
          userId: req.createdById,
          type: isShortfall ? 'WARNING' : 'INFO',
          title: `Issued quantity updated — ${req.serialNo}`,
          message: isShortfall
            ? `${oldQty} → ${newQty} ${unit} (you asked for ${qtyRequested}) — ${itemName}. Reason: ${reason}`
            : `${oldQty} → ${newQty} ${unit} — ${itemName}.`,
          relatedEntityId: req.id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);

        // Escalate a shortfall to the requester's manager(s) too — they own the
        // "asked for 100, got 50" discrepancy. Same manager→dept-admin fallback
        // the approval-needed ping uses, so it lands even without a direct link.
        if (isShortfall) {
          const requester = await tx.user.findUnique({
            where: { id: req.createdById },
            select: { name: true },
          });
          const requesterName = requester?.name || 'A team member';
          const managerMsg = `${requesterName}: ${oldQty} → ${newQty} ${unit} (asked for ${qtyRequested}), by ${currentUser.name} — ${itemName}. Reason: ${reason}`;
          // Every manager who covers the requester, not just explicit links.
          const managerIds = await managersCoveringUser(tx, req.createdById);
          if (managerIds.length > 0) {
            await this.notifications.createManyNotifications(
              managerIds.map((managerId: string) => ({
                userId: managerId,
                type: 'WARNING' as const,
                title: `Issue qty adjusted — ${req.serialNo}`,
                message: managerMsg,
                relatedEntityId: req.id,
                relatedEntityType: 'COMPONENT_REQUEST',
              })),
              tx,
            );
          } else {
            const deptAdmins = await tx.adminDepartment.findMany({
              where: { user: { role: UserRole.ADMIN, isActive: true, deletedAt: null }, departmentId: req.departmentId },
              select: { userId: true },
            });
            await this.notifications.createManyNotifications(
              deptAdmins
                .filter((ad: { userId: string }) => ad.userId !== req.createdById)
                .map((ad: { userId: string }) => ({
                  userId: ad.userId,
                  type: 'WARNING' as const,
                  title: `Issue qty adjusted — ${req.serialNo}`,
                  message: managerMsg,
                  relatedEntityId: req.id,
                  relatedEntityType: 'COMPONENT_REQUEST',
                })),
              tx,
            );
          }
        }

        return updated;
      });
      // Announced after the transaction commits, so a rolled-back stock claim
      // can't leave people notified about a change that didn't happen.
      if (natureChanging) {
        await this.announceNatureChange(currentUser, req, data.nature, natureNote);
      }
      return txResult;
    }

    // Where a nature-only edit from the clerk actually lands: no qtyIssued in
    // the body, so neither branch above runs. Confirming the handover lands
    // here too — it is just `issuedConfirmedAt` on the body.
    //
    // Whether this is the moment of handover has to be decided BEFORE the
    // write, because afterwards `req` is the only record of what the row
    // looked like beforehand and every confirm would read as the first one.
    const confirmingHandover =
      data.issuedConfirmedAt != null && req.issuedConfirmedAt == null;

    const plain = await this.prisma.componentRequest.update({ where: { id }, data });
    if (natureChanging) {
      await this.announceNatureChange(currentUser, req, data.nature, natureNote);
    }

    // The step that actually records the handover used to tell the requester
    // nothing. The only message they ever got was the one at issue time, which
    // claimed they had collected the items before this step had run — so the
    // true event was silent and the premature one spoke. Now each says what is
    // true when it is sent.
    //
    // Deliberately not inside a transaction: the write above has already
    // committed, and a failed notification must not undo a confirmed handover.
    // The requester is the recipient — the clerk is the one clicking.
    if (confirmingHandover) {
      const item = req.inventoryItemId
        ? await this.prisma.inventoryItem.findUnique({
            where: { id: req.inventoryItemId },
            select: { name: true },
          })
        : null;
      // Same `qty× name` shape as the "Ready to collect" message above, so the
      // pair reads as one story rather than two unrelated notifications.
      const qty = Number(req.qtyIssued ?? 0);
      await this.notifications.createNotification({
        userId: req.createdById,
        type: 'INFO',
        title: `Collected — ${req.serialNo}`,
        message: `${qty}× ${item?.name || 'the item'} — handover confirmed by ${currentUser.name}.`,
        relatedEntityId: req.id,
        relatedEntityType: 'COMPONENT_REQUEST',
      });
    }

    return plain;
  }

  /**
   * Approves a request (Admin/Super Admin/Manager).
   * A user cannot approve their own request — separation of duties.
   * SUPER_ADMIN is also blocked from self-approval; if they raised the request,
   * another approver must sign off.
   */
  async approveRequest(currentUser: AuthenticatedUser, id: string, qtyRequested?: number) {
    return this.prisma.$transaction(async (tx) => {
      return this.approveRequestInTx(tx, currentUser, id, qtyRequested);
    });
  }

  /**
   * Transactional core of approve. Pulled out so the BOM consolidated-slip
   * approval flow can call this N times inside one outer transaction
   * (atomic: any single line failing rolls the whole batch back).
   */
  async approveRequestInTx(tx: any, currentUser: AuthenticatedUser, id: string, qtyRequested?: number) {
    // `inventoryItem` is included for the stock check on an adjusted approval
    // below — without it the check reads an undefined stock as zero and
    // refuses every change.
    const req = await tx.componentRequest.findUnique({
      where: { id },
      include: { inventoryItem: { select: { name: true, stock: true } } },
    });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== RequestStatus.PENDING) throw new BadRequestException(`Cannot approve request in ${req.status} state`);
    if (req.createdById === currentUser.id) {
      throw new ForbiddenException('You cannot approve a request you raised.');
    }

    // Approver scope check. Without this, ANY manager could approve
    // ANY request org-wide — confirmed live: manager1 (Electronic dept)
    // approved user2's request from a different dept where user2 isn't
    // in manager1's team.
    //
    // Rules:
    //   - SUPER_ADMIN: org-wide approver, no further check.
    //   - ADMIN: must be admin on the request's department.
    //   - MANAGER: requester must be a direct report, or sit in the
    //     manager's own department or one nested under it.
    //   - Other roles: implicit fail — only the three above approve
    //     requests anyway (request controller gates by @Roles).
    // FINANCE approves as Associate Finance's manager — same check, by role.
    if (currentUser.role === 'MANAGER' || currentUser.role === 'FINANCE') {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone
      // in a sub-department with no reporting line.
      const covers = await managerCoversUser(tx, currentUser, req.createdById);
      if (!covers) {
        throw new ForbiddenException(
          'You can only approve requests from your own reports, or from your department and the departments under it.',
        );
      }
    } else if (currentUser.role === 'ADMIN') {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(req.departmentId)) {
        throw new ForbiddenException(
          'You can only approve requests from departments you administer.',
        );
      }
    }

    // Atomic claim — without this, two managers (or the same one
    // hitting twice) can both pass the PENDING check above and BOTH
    // run the update, with the SECOND winner overwriting the first's
    // approvedById + approvedAt. Confirmed live: firing 5 parallel
    // /approve calls produced 3 successful 200s with three different
    // approvedAt timestamps before the optimistic check kicked in.
    // `updateMany WHERE status=PENDING` is the standard race-free
    // claim: exactly one row will flip, the rest see count=0.
    // Approving a DIFFERENT quantity from the one asked for. Without this the
    // only way to say "you asked for 100, you may have 40" was to reject and
    // make the person raise it again.
    //
    // Validated against the same rule as create() and reviseRequest(): the
    // quantity on a request never exceeds what is on the shelf right now.
    // Checked here rather than in the DTO because it needs the item.
    const oldQty = Number(req.qtyRequested);
    const newQty = qtyRequested === undefined ? oldQty : Number(qtyRequested);
    const qtyChanged = newQty !== oldQty;
    if (qtyChanged) {
      const onHand = Number(req.inventoryItem?.stock ?? 0);
      if (newQty > onHand) {
        throw new BadRequestException(
          `Cannot approve ${newQty} of "${req.inventoryItem?.name ?? 'this item'}". Only ${onHand} available.`,
        );
      }
    }

    // The new quantity rides INSIDE the atomic claim rather than being a
    // second update: `updateMany WHERE status=PENDING` is what makes exactly
    // one approver win, and a separate write would land even for the loser.
    const claim = await tx.componentRequest.updateMany({
      where: { id, status: RequestStatus.PENDING },
      data: {
        status: RequestStatus.APPROVED,
        approvedById: currentUser.id,
        approvedAt: new Date(),
        ...(qtyChanged ? { qtyRequested: newQty } : {}),
      },
    });
    if (claim.count === 0) {
      // Another approver landed first between our findUnique and our
      // update. Their write is authoritative; surface the same error
      // shape as the optimistic check.
      const fresh = await tx.componentRequest.findUnique({ where: { id }, select: { status: true } });
      throw new BadRequestException(`Cannot approve request in ${fresh?.status ?? 'UNKNOWN'} state`);
    }
    const updated = await tx.componentRequest.findUnique({
      where: { id },
      include: { inventoryItem: true },
    });

    await this.approvalHistory.logAction(
      tx, 'REQUEST', id, 'APPROVED', currentUser.id,
      qtyChanged ? `Approved with quantity changed ${oldQty} → ${newQty}` : undefined,
    );

    // Notify the requestor.
    if (req.createdById !== currentUser.id) {
      await this.notifications.createNotification({
        userId: req.createdById,
        type: 'INFO',
        title: qtyChanged
          ? `Approved for ${newQty}, not ${oldQty} — ${req.serialNo}`
          : `Request approved — ${req.serialNo}`,
        // A changed quantity leads, because it is the part they did not ask
        // for. Saying only "approved" and quietly handing over a different
        // number is how someone collects 40 believing 100 is coming.
        message: qtyChanged
          ? `${currentUser.name} approved ${updated.inventoryItem?.name || 'a component'} for ${newQty}, not the ${oldQty} you asked for. It is now waiting to be handed out.`
          : `${currentUser.name} approved ${req.serialNo} for ${updated.inventoryItem?.name || 'a component'} — it's now waiting to be handed out.`,
        relatedEntityId: id,
        relatedEntityType: 'COMPONENT_REQUEST',
      }, tx);
    }

    // Approval moved the request into the inventory issue queue — ping every
    // INVENTORY clerk so it surfaces in their bell, not just as a sidebar badge.
    // Only entry point is the single-request approve endpoint; BOM-routed
    // requests are notified separately by routeBom, so no double-ping. Global
    // role → no department filter.
    const inventoryUsers = await tx.user.findMany({
      where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
      select: { id: true },
    });
    await this.notifications.createManyNotifications(
      inventoryUsers
        .filter((u: { id: string }) => u.id !== currentUser.id)
        .map((u: { id: string }) => ({
          userId: u.id,
          type: 'INFO' as const,
          title: `New request to issue — ${req.serialNo}`,
          // newQty, not req.qtyRequested: `req` was read before the claim, so
          // an adjusted approval would have sent the clerk the old figure.
          message: `${updated.inventoryItem?.name || 'A component'} (${newQty}×) for ${req.serialNo} was approved — ready to issue.`,
          relatedEntityId: id,
          relatedEntityType: 'COMPONENT_REQUEST',
        })),
      tx,
    );

    return updated;
  }

  /**
   * Rejects a pending request.
   */
  async rejectRequest(currentUser: AuthenticatedUser, id: string, reason?: string) {
    return this.prisma.$transaction(async (tx) => {
      return this.rejectRequestInTx(tx, currentUser, id, reason);
    });
  }

  /**
   * Transactional core of reject. Symmetric with `approveRequestInTx` —
   * used by the BOM consolidated-slip flow when the manager unticks a
   * line (untick = reject; the slip wraps approve + reject in one atomic
   * batch so the requester gets one consolidated outcome instead of
   * N piecemeal notifications).
   */
  async rejectRequestInTx(tx: any, currentUser: AuthenticatedUser, id: string, reason?: string) {
    const req = await tx.componentRequest.findUnique({ where: { id }, include: { inventoryItem: true } });
    if (!req) throw new NotFoundException('Request not found');
    if (req.status !== RequestStatus.PENDING) throw new BadRequestException(`Cannot reject request in ${req.status} state`);
    const trimmedReason = reason?.trim();
    if (!trimmedReason) throw new BadRequestException('A reason is required when rejecting a request.');

    // Same approver-scope check as approve — a manager rejecting a
    // request from someone they don't manage would be just as much of
    // a control bypass as approving it.
    // FINANCE approves as Associate Finance's manager — same check, by role.
    if (currentUser.role === 'MANAGER' || currentUser.role === 'FINANCE') {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone
      // in a sub-department with no reporting line.
      const covers = await managerCoversUser(tx, currentUser, req.createdById);
      if (!covers) {
        throw new ForbiddenException(
          'You can only reject requests from your own reports, or from your department and the departments under it.',
        );
      }
    } else if (currentUser.role === 'ADMIN') {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(req.departmentId)) {
        throw new ForbiddenException(
          'You can only reject requests from departments you administer.',
        );
      }
    }

    // Same atomic-claim pattern as approveRequestInTx — defends
    // against two approvers (or one approver double-clicking) both
    // passing the PENDING check and both committing a reject.
    const claim = await tx.componentRequest.updateMany({
      where: { id, status: RequestStatus.PENDING },
      data: {
        status: RequestStatus.REJECTED,
        approvedById: currentUser.id,
        approvedAt: new Date(),
        rejectionReason: trimmedReason,
      },
    });
    if (claim.count === 0) {
      const fresh = await tx.componentRequest.findUnique({ where: { id }, select: { status: true } });
      throw new BadRequestException(`Cannot reject request in ${fresh?.status ?? 'UNKNOWN'} state`);
    }
    const updated = await tx.componentRequest.findUnique({ where: { id } });

    await this.approvalHistory.logAction(tx, 'REQUEST', id, 'REJECTED', currentUser.id, trimmedReason);

    if (req.createdById !== currentUser.id) {
      await this.notifications.createNotification({
        userId: req.createdById,
        type: 'WARNING',
        title: `Request not approved — ${req.serialNo}`,
        message: `${currentUser.name} turned down your request for ${req.inventoryItem?.name || 'a component'}: ${trimmedReason}`,
        relatedEntityId: id,
        // COMPONENT_REQUEST (not REQUEST) so the requester's card deep-links to
        // their tracker with ?openRequest — matching the approve path. 'REQUEST'
        // is reserved for the return-reminder flow, which routes elsewhere.
        relatedEntityType: 'COMPONENT_REQUEST',
      }, tx);
    }

    return updated;
  }

  /**
   * Issues the item. Supports partial fulfilment + auto-raising a back-order indent
   * for the shortfall.
   *
   * @param qtyToIssue   Optional. Defaults to the remaining unissued qty.
   *                     Pass a smaller number for explicit partial fulfilment.
   * @param autoRaiseBackorder When true and a shortfall remains, auto-create an
   *                     indent for the leftover qty linked back to this request.
   */
  async issueRequest(
    currentUser: AuthenticatedUser,
    id: string,
    qtyToIssue?: number,
    autoRaiseBackorder?: boolean,
  ) {
    return this.prisma.$transaction(async (tx) => {
      return this.issueRequestInTx(tx, currentUser, id, qtyToIssue, autoRaiseBackorder);
    });
  }

  /**
   * Transactional core of issuance. Pulled out so the BOM Batches bulk-issue
   * flow can call it N times inside ONE outer transaction (atomic batch:
   * if any single line throws, the whole batch rolls back instead of leaving
   * stock half-decremented).
   *
   * Validates upfront (status, self-issue guard), then runs the same body the
   * old single-call version used. Stamping issuedById on the row lets the
   * History drawer show "Issued X on {date} by {clerk}" without an extra
   * join against InventoryEvent.
   */
  async issueRequestInTx(
    tx: any,
    currentUser: AuthenticatedUser,
    id: string,
    qtyToIssue?: number,
    autoRaiseBackorder?: boolean,
  ) {
    const check = await tx.componentRequest.findUnique({ where: { id } });
    if (!check) throw new NotFoundException('Request not found');
    if (check.status === RequestStatus.RETURNED) {
      throw new BadRequestException('This request has already been returned');
    }
    // Approval gate. Inventory can only issue requests that have been
    // approved by the manager (APPROVED) or are already in the
    // partial-issue queue (YET_TO_ISSUE — approved + partially
    // delivered via a back-order). PENDING / REJECTED / IN_USE etc.
    // are never issuable from this entry point.
    //
    // Without this guard a clerk could click "Issue" on a still-pending
    // request and bypass the entire approval chain — confirmed live in
    // testing (REQ-005 went straight to IN_USE without any manager
    // approval). This is the control fix.
    if (
      check.status !== RequestStatus.APPROVED &&
      check.status !== RequestStatus.YET_TO_ISSUE
    ) {
      throw new BadRequestException(
        `Cannot issue ${check.serialNo} — it is ${check.status}, not APPROVED. The manager must approve the request before inventory can issue.`,
      );
    }
    // Separation of duties: the same person can't both raise *and* hand themselves
    // the stock. SUPER_ADMIN gets the same restriction. If a self-issue is genuinely
    // needed, someone else has to perform it.
    if (check.createdById === currentUser.id) {
      throw new ForbiddenException('You cannot issue a request you raised yourself.');
    }
    // Same reach as approving: an Admin issues within the departments they
    // run, a Manager for the people they cover. Inventory and the Super Admin
    // are the store and issue anything. Without this any Manager or Admin
    // could issue any approved request in the organisation.
    if (currentUser.role === UserRole.ADMIN) {
      const depts = getAdminDepartmentIds(currentUser) ?? [];
      if (!depts.includes(check.departmentId)) {
        throw new ForbiddenException('You can only issue requests in departments you administer.');
      }
    } else if (currentUser.role === UserRole.MANAGER) {
      if (!(await managerCoversUser(tx, currentUser, check.createdById))) {
        throw new ForbiddenException('You can only issue requests for people you manage.');
      }
    }

    {
      // Re-fetch inside the transaction for accurate stock data (prevents races).
      // `project` is included because the allotment notifications name it.
      // Without it `req.project` was always undefined and both messages fell
      // back to the literal "its project" — so the notice meant to say WHICH
      // project drained the free pool never once said which.
      const req = await tx.componentRequest.findUnique({
        where: { id },
        include: { inventoryItem: true, project: { select: { name: true } } },
      });
      if (!req) throw new NotFoundException('Request not found');

      const item = await tx.inventoryItem.findUnique({ where: { id: req.inventoryItemId } });
      if (!item) throw new NotFoundException('Inventory item not found');

      const alreadyIssued = Number(req.qtyIssued || 0);
      const qtyRequested = Number(req.qtyRequested);
      // Rounded to the two places stored: 0.3 − 0.1 is 0.19999… in JavaScript.
      const remaining = Math.round((qtyRequested - alreadyIssued) * 100) / 100;
      if (remaining <= 0) {
        throw new BadRequestException('This request has already been fully issued');
      }

      // Default: issue as much as is needed and available.
      const requestedToIssue = qtyToIssue ?? remaining;
      if (requestedToIssue < 0) {
        throw new BadRequestException('qtyToIssue must be >= 0');
      }
      // qtyToIssue === 0 is intentional when stock is empty and the caller
      // wants to queue the request behind a back-order indent
      // (autoRaiseBackorder=true). The zero-stock partial modal submits this
      // exact shape. Reject the no-op case where they don't want a back-order
      // either — that's just a wasted API call with no effect.
      if (requestedToIssue === 0 && !autoRaiseBackorder) {
        throw new BadRequestException('qtyToIssue=0 only makes sense when autoRaiseBackorder=true (queue the request behind an indent)');
      }
      if (requestedToIssue > remaining) {
        throw new BadRequestException(`Cannot issue ${requestedToIssue} — only ${remaining} remaining on this request`);
      }

      // Race-free claim on the request row itself. Every check above this
      // point — the status gate at the top of the method, `remaining`, the
      // fully-issued guard — is read-then-act, so two clerks (or one
      // double-click) can both read APPROVED with the same qtyIssued and both
      // proceed. The conditional decrement below only protects the *shelf*
      // from going negative, so when stock is plentiful both land: the
      // request still reads qtyIssued=2 while stock drops by 4. Confirmed
      // live — 2 parallel /issue calls on a qty-2 request deducted 4, and 5
      // parallel calls deducted 10, with the row unchanged either way.
      //
      // Same `updateMany` claim that approve/reject/return already use. It
      // pins qtyIssued as well as status because the status gate admits
      // YET_TO_ISSUE — a row that has already been issued against once — and
      // there status alone would let two concurrent partials through, each
      // adding its own qty to the same starting value. (Not reproduced: the
      // partial paths I drove all landed in IN_USE, which the status gate
      // rejects before reaching here. The pin is the cheap defensive half of
      // the claim, not a fix for an observed second bug.)
      const issueClaim = await tx.componentRequest.updateMany({
        where: {
          id,
          status: { in: [RequestStatus.APPROVED, RequestStatus.YET_TO_ISSUE] },
          qtyIssued: req.qtyIssued,
        },
        data: { qtyIssued: alreadyIssued + requestedToIssue },
      });
      if (issueClaim.count === 0) {
        throw new ConflictException(
          `${req.serialNo} was just issued by someone else — refresh and try again.`,
        );
      }

      // Atomic conditional decrement: only succeeds if there's still enough stock
      // when the write hits the DB. Prevents two concurrent issues from both seeing
      // stock=100, both writing stock=70/50, and silently losing one decrement.
      // Project allotments are BINDING: take from the bucket this request
      // draws on (its project, or the unallotted pool when it has none) and
      // refuse before touching stock if that bucket is short. Checked first so
      // the clerk gets "only 2 allotted to Gateway" rather than the generic
      // out-of-stock message below, which would be misleading when the shelf
      // is full but reserved for someone else.
      const issuedFromAllotment = await this.allocation.consume(
        tx, req.inventoryItemId, req.projectId ?? null, requestedToIssue, {
          itemName: item.name, unit: item.unit, projectName: (req as any).project?.name,
        });
      const computedStatusAfter = computeStockStatus(Number(item.stock) - requestedToIssue);
      const decResult = await tx.inventoryItem.updateMany({
        where: { id: req.inventoryItemId, stock: { gte: requestedToIssue } },
        data: { stock: { decrement: requestedToIssue }, status: computedStatusAfter, totalIssued: { increment: requestedToIssue } },
      });
      if (decResult.count === 0) {
        const fresh = await tx.inventoryItem.findUnique({ where: { id: req.inventoryItemId }, select: { stock: true } });
        throw new BadRequestException(`Cannot issue ${requestedToIssue} — only ${fresh?.stock ?? 0} in stock`);
      }
      const newStock = Number(item.stock) - requestedToIssue;

      let dueDate = req.dueDate;
      if (req.nature === Nature.TEMPORARY) {
          dueDate = this.computeDueDate(new Date(), req.durationValue, req.durationUnit);
      }

      const newQtyIssued = alreadyIssued + requestedToIssue;
      const isPartial = newQtyIssued < qtyRequested;
      const shortfallAfter = qtyRequested - newQtyIssued;

      // Auto-raise (or consolidate into) a back-order indent for the shortfall.
      let backorderIndentId: string | null = req.backorderIndentId;
      let backorderSerialNo: string | null = null;
      if (isPartial && autoRaiseBackorder && !req.backorderIndentId) {
        const backorderDeptId = item.departmentId || req.departmentId;
        // Look for an existing open back-order we can consolidate into. Three
        // constraints, all matter for production safety at 300+ users:
        //   - same department (stock destination must match the indent's dept,
        //     otherwise receive would refill the wrong inventory pool)
        //   - status=PENDING only (once an indent moves to APPROVED /
        //     QUOTATION_IN_PROGRESS / further, it's committed to a vendor —
        //     editing the qty mid-flight would silently break the quote)
        //   - was auto-raised (don't auto-edit manually-typed indents that
        //     a human carefully shaped)
        // Item linkage is via IndentItem.inventoryItemId (Phase 1 FK) so a
        // rename of the inventory item between issues doesn't split what
        // should logically be one indent line.
        const existingIndent = await tx.indent.findFirst({
          where: {
            departmentId: backorderDeptId,
            isAutoRaised: true,
            status: 'PENDING',
            items: { some: { inventoryItemId: item.id } },
          },
          include: {
            items: { where: { inventoryItemId: item.id }, take: 1 },
          },
        });

        if (existingIndent && existingIndent.items.length > 0) {
          // Consolidate: bump qty on the existing matching IndentItem.
          const targetLine = existingIndent.items[0];
          const newLineQty = Number(targetLine.qty) + shortfallAfter;
          await tx.indentItem.update({
            where: { id: targetLine.id },
            data: { qty: newLineQty },
            // total stays 0 (unitAmount is 0 until Procurement quotes).
          });
          // Add this requestor as a responsible person so they show up in the
          // indent's responsible list (used by approval routing + visibility).
          // Idempotent — compound-key upsert no-ops if already present.
          await tx.indentResponsiblePerson.upsert({
            where: {
              indentId_userId: { indentId: existingIndent.id, userId: req.createdById },
            },
            update: {},
            create: { indentId: existingIndent.id, userId: req.createdById },
          });
          backorderIndentId = existingIndent.id;
          backorderSerialNo = existingIndent.serialNo;

          await this.approvalHistory.logAction(
            tx, 'INDENT', existingIndent.id, 'INDENT_QTY_INCREMENTED', currentUser.id,
            `Auto-consolidated back-order from ${req.serialNo} (+${shortfallAfter} ${item.unit}). Line total: ${newLineQty} ${item.unit}.`,
          );
        } else {
          // No open indent for this item — create fresh.
          const serialNo = await generateSerial(tx, 'indent', 'IND');
          const backorder = await tx.indent.create({
            data: {
              serialNo,
              projectId: req.projectId,
              // The indent's dept = the dept where the stock physically lives (item.departmentId),
              // NOT the requestor's dept. That way RECEIVED → STOCK_IN refills the same item the
              // request was drawn from, and tech-approval routes to the admin who owns that stock.
              departmentId: backorderDeptId,
              createdById: req.createdById,
              currency: 'INR',
              grandTotal: 0, // procurement fills the unit price during quotation
              status: 'PENDING',
              techApprovalStatus: 'PENDING',
              ceoApprovalStatus: 'APPROVED', // grandTotal=0 → no CEO gate
              currentHolder: 'Department Admin',
              holderSince: new Date(),
              emergency: false,
              isAutoRaised: true,
              items: { create: [{
                name: item.name,
                partNumber: null,
                description: `Back-order for request ${req.serialNo}`,
                qty: shortfallAfter,
                unit: item.unit,
                unitAmount: 0,
                currency: 'INR',
                // Auto-raised back-orders don't have a URL (the user
                // requested from existing inventory, not from a vendor
                // page). We set a stable, non-empty placeholder so the
                // schema's non-null constraint is satisfied AND
                // procurement is told plainly that they need to
                // research this themselves before quoting. Earlier
                // versions silently wrote `''` which left procurement
                // staring at a blank URL column.
                url: 'AUTO_RAISED — procurement to research',
                purpose: `To cover the shortfall on request ${req.serialNo}`,
                total: 0,
                category: item.category,
                // Stable FK so the receive flow can match this line back to the
                // same inventory row even if someone renames the item between
                // now and arrival. Also the key for consolidation (above).
                inventoryItemId: item.id,
              }] },
              responsiblePersons: { create: [{ userId: req.createdById }] },
            },
          });
          backorderIndentId = backorder.id;
          backorderSerialNo = serialNo;

          await this.approvalHistory.logAction(
            tx, 'INDENT', backorder.id, 'AUTO_RAISED', currentUser.id,
            `Auto-raised by ${currentUser.name} to cover ${shortfallAfter} ${item.unit} shortfall on request ${req.serialNo}`,
          );
        }

        // Notify the requestor. Linking to the INDENT (not the request)
        // because the actionable next step for the user is tracking the
        // indent's progress — Phase 4 click-through opens the indent timeline.
        // Two message variants: out-of-stock (zero issued) reads as "queued"
        // because "Only 0 of N could be issued" is misleading — nothing was
        // physically issued, the request is sitting in the queue.
        const notifMessage = requestedToIssue === 0
          ? `Your request for ${req.qtyRequested}x ${item.name} is queued — inventory was out of stock. An indent (${backorderSerialNo}) has been raised; you'll be notified once it arrives.`
          : `Only ${requestedToIssue} of ${req.qtyRequested}x ${item.name} could be issued — inventory was low. An indent (${backorderSerialNo}) has been raised for the remaining ${shortfallAfter}; you'll be notified once it arrives.`;
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'WARNING',
          title: requestedToIssue === 0
            ? `Request queued — ${req.serialNo}`
            : `Partial fulfilment — ${req.serialNo}`,
          message: notifMessage,
          relatedEntityId: backorderIndentId,
          relatedEntityType: 'INDENT',
        }, tx);
      }

      // Always reflect the actual outstanding shortfall when there's a linked
      // back-order. Previously this was only set on the *first* partial issue,
      // so subsequent partials left a stale qtyShortfall value (overstating what
      // was still owed). When the back-order arrives, redemption then double-counts.
      const stillOutstanding = backorderIndentId ? Math.max(qtyRequested - newQtyIssued, 0) : 0;
      // Status semantics: only flip to IN_USE if we *actually* issued something
      // physical (newQtyIssued > 0). If qtyIssued is still 0, the request is
      // queued behind a back-order — YET_TO_ISSUE is the right state. The
      // user's Claim click on the back-order arrival notification will flip
      // it to IN_USE via redeemShortfall(). This also keeps the IssueSlipsPage
      // history modal from listing zero-quantity "issues" that never happened.
      const issuedAnything = newQtyIssued > 0;
      const updatedReq = await tx.componentRequest.update({
        where: { id },
        data: {
          status: issuedAnything ? RequestStatus.IN_USE : RequestStatus.YET_TO_ISSUE,
          qtyIssued: newQtyIssued,
          // Running total, not a replacement: a partial issue can be topped up
          // later, and each top-up draws on the tag again before the free pool.
          qtyFromAllotment: Number(req.qtyFromAllotment ?? 0) + issuedFromAllotment,
          // Don't stamp issuedAt when nothing was issued — it'd make the row
          // look like it was handed over at this timestamp.
          issuedAt: issuedAnything ? (req.issuedAt || new Date()) : req.issuedAt,
          // Track WHO physically handed over the stock. Set on the first
          // hand-over only — keeps the original issuer attribution even on
          // subsequent partial top-ups by a different clerk (rare; this
          // matches how issuedAt is preserved).
          issuedById: issuedAnything ? (req.issuedById || currentUser.id) : req.issuedById,
          dueDate: issuedAnything ? dueDate : req.dueDate,
          qtyShortfall: stillOutstanding,
          backorderIndentId,
        },
      });

      // The tag did not cover it and the rest came out of general stock.
      //
      // That is allowed — an allotment reserves stock against OTHER projects,
      // not against the one it belongs to — but it shrinks the pool everyone
      // else draws on, and it does so without anyone deciding to. The clerk
      // issuing it sees the split on the confirm dialog; the rest of the
      // inventory team finds out when something they expected to be there
      // isn't. So the people who manage the shelf are told at the time.
      const issuedFromFree = requestedToIssue - issuedFromAllotment;
      if (issuedFromFree > 0 && req.projectId && issuedAnything) {
        const projectName = req.project?.name ?? 'its project';
        // Read the pool back instead of deriving it: both the stock decrement
        // and the tag update have landed by now, so this is the real figure
        // rather than one computed from values read before the writes.
        const freeAfter = await this.allocation.availableFor(tx, req.inventoryItemId, null);
        const unitLabel = item.unit || 'units';
        const inventoryUsers = await tx.user.findMany({
          where: { role: UserRole.INVENTORY, isActive: true, deletedAt: null },
          select: { id: true },
        });
        // The issuing clerk is NOT excluded here, unlike the "new request to
        // issue" ping above. That one asks someone to go and do something, so
        // telling them about their own click is noise. This one is a record
        // that the free pool shrank — the dialog that showed the split is
        // gone the moment it is dismissed, and on a team with a single clerk
        // excluding the actor means the notice reaches nobody at all.
        await this.notifications.createManyNotifications(
          inventoryUsers
            .map((u: { id: string }) => ({
              userId: u.id,
              type: 'INFO' as const,
              title: `General stock used — ${req.serialNo}`,
              // Trimmed to the two facts the shelf needs: how much left the
              // free pool, and how much of it is left. The old wording built a
              // possessive as `${projectName}'s`, which reads as "Writers's"
              // for any project whose name ends in s.
              message:
                `${item.name}: ${issuedFromFree} ${unitLabel} from general stock for ${projectName}. ` +
                `${freeAfter} ${unitLabel} unallotted left.`,
              relatedEntityId: id,
              relatedEntityType: 'COMPONENT_REQUEST',
            })),
          tx,
        );

        // The requester is told too, because this is the moment their project
        // runs out: `fromTag` is min(qty, tag), so the only way general stock
        // gets touched is if the tag was drained to zero first. Until now they
        // heard nothing and found out the next time they asked for one.
        //
        // Two wordings, because a project that never had an allotment has not
        // "used one up" — saying so would invent a reservation that never
        // existed.
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'INFO',
          title: issuedFromAllotment > 0
            ? `Allotment used up — ${req.serialNo}`
            : `Taken from general stock — ${req.serialNo}`,
          message: issuedFromAllotment > 0
            ? `${item.name}: ${issuedFromAllotment} from the ${projectName} allotment, ` +
              `${issuedFromFree} from general stock. None left allotted.`
            : `${item.name}: all ${issuedFromFree} from general stock. ` +
              `Nothing allotted to ${projectName}.`,
          relatedEntityId: id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);
      }

      // Audit action mirrors the state: QUEUED when nothing physical happened
      // (stock=0 case → back-order raised, request queued), PARTIAL_ISSUED when
      // some-but-not-all, ISSUED on a full hand-over.
      const auditAction = !issuedAnything ? 'QUEUED' : isPartial ? 'PARTIAL_ISSUED' : 'ISSUED';
      await this.approvalHistory.logAction(
        tx, 'REQUEST', id, auditAction, currentUser.id,
        `Issued ${requestedToIssue}/${req.qtyRequested} ${item.unit}`,
      );

      // Only log a STOCK_OUT InventoryEvent when stock actually moved.
      // Logging a quantityChange=0 event would pollute the audit trail and
      // look like a phantom transaction in the inventory history.
      if (issuedAnything) {
        await this.inventoryEventService.logEvent(tx, {
          inventoryItemId: req.inventoryItemId,
          eventType: InventoryEventType.STOCK_OUT,
          quantityChange: -requestedToIssue,
          stockAfter: newStock,
          componentRequestId: id,
          performedById: currentUser.id,
          notes: `Issued ${requestedToIssue} via request ${req.serialNo}${isPartial ? ` (partial — ${shortfallAfter} on back-order)` : ''}`,
        });
      }

      // Full-issue notification (skip when we already sent the partial notification above).
      if (!isPartial) {
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'INFO',
          // "Items handed out / collected in full" was sent HERE, at the moment
          // stock moves — which is not the moment anyone collects anything.
          // The clerk confirms the physical handover separately, by setting
          // `issuedConfirmedAt`, and until that happens the app's own record
          // says the person has not taken the item. So the requester was being
          // told they had collected something while the slip still sat on the
          // clerk's active list waiting to be handed over.
          //
          // This one now says only what is true when it is sent: the stock is
          // reserved and waiting. The "collected" half moved to the confirm
          // step, which previously notified nobody at all.
          title: `Ready to collect — ${req.serialNo}`,
          message: `${req.qtyRequested}× ${item.name} — set aside for you at the inventory desk.`,
          relatedEntityId: req.id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);
      } else if (!backorderIndentId) {
        // Partly issued with NO back-order raised — the one path that used to
        // tell the requester nothing at all.
        //
        // The partial notification above lives inside the back-order branch, and
        // the full-issue one is guarded by !isPartial, so someone who asked for
        // 10 and was handed 5 with nothing ordered for the rest fell between the
        // two and simply never heard. They would find out by noticing.
        //
        // The UI does not currently produce this combination (it sets
        // autoRaiseBackorder whenever there is a shortfall), so this closes an
        // API-reachable hole rather than a live one — but "the caller happens to
        // always pass the right flag" is not something to rely on for whether a
        // person gets told what they were given.
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'WARNING',
          title: `Partly issued — ${req.serialNo}`,
          message: `${requestedToIssue} of ${req.qtyRequested}× ${item.name} handed over. Nothing has been ordered for the remaining ${shortfallAfter}.`,
          relatedEntityId: req.id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);
      }

      // If this request belongs to a BOM, this hand-over might have been the
      // last outstanding line — re-check whether the whole BOM is now fully
      // fulfilled (→ COMPLETED). Idempotent + no-ops for non-BOM requests or
      // when other lines are still pending.
      if (updatedReq.bomListId) {
        await this.bomFulfillment.maybeCompleteBom(tx, updatedReq.bomListId, currentUser.id);
      }

      return updatedReq;
    }
  }

  /**
   * Bulk-issue N requests inside ONE transaction. Used by the BOM Batches
   * inventory page (Issue selected). Any single line throwing rolls the
   * whole batch back, mirroring BomListsService.submit — predictable for
   * the clerk ("either everything goes through, or nothing does").
   *
   * Per-line shape:
   *   { requestId, qtyToIssue?, autoRaiseBackorder? }
   *
   * Self-issue guard, status checks, stock decrement, back-order auto-raise,
   * notifications, audit logging — all delegated to `issueRequestInTx`. We
   * don't duplicate that logic here.
   *
   * Returns the spawned/updated rows so the frontend can render per-line
   * outcome chips (issued / partial+backorder).
   */
  async bulkIssueRequests(
    currentUser: AuthenticatedUser,
    items: Array<{ requestId: string; qtyToIssue?: number; autoRaiseBackorder?: boolean }>,
  ) {
    if (!items || items.length === 0) {
      throw new BadRequestException('No items supplied for bulk issue.');
    }
    // Dedupe ids — clerk could submit the same row twice via a UI hiccup.
    // The DB would handle it (each issueRequestInTx would fail the second
    // call with "already fully issued") but a 400 here is clearer.
    const ids = items.map(i => i.requestId);
    const uniqIds = new Set(ids);
    if (uniqIds.size !== ids.length) {
      throw new BadRequestException('Duplicate requestId in bulk-issue payload.');
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const issued: any[] = [];
      for (const line of items) {
        const updated = await this.issueRequestInTx(
          tx,
          currentUser,
          line.requestId,
          line.qtyToIssue,
          line.autoRaiseBackorder,
        );
        issued.push(updated);
      }
      return issued;
    });

    return {
      issuedCount: result.length,
      issued: result.map(r => ({
        id: r.id,
        serialNo: r.serialNo,
        status: r.status,
        qtyIssued: r.qtyIssued,
        qtyShortfall: r.qtyShortfall,
        backorderIndentId: r.backorderIndentId,
      })),
    };
  }

  /**
   * The user redeems the back-ordered shortfall once it's in stock again.
   * Re-validates current stock to handle the case where someone else grabbed it first.
   */
  async redeemShortfall(currentUser: AuthenticatedUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const req = await tx.componentRequest.findUnique({ where: { id }, include: { inventoryItem: true } });
      if (!req) throw new NotFoundException('Request not found');
      if (([UserRole.USER, UserRole.LAB, UserRole.MANAGER, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE] as UserRole[]).includes(currentUser.role) && req.createdById !== currentUser.id) {
        throw new ForbiddenException('Only the requestor can claim their back-ordered shortfall.');
      }
      const outstanding = Number(req.qtyShortfall || 0);
      if (outstanding <= 0) {
        throw new BadRequestException('No shortfall to claim on this request.');
      }
      // Only a request still waiting for its parts can claim them. Return,
      // disposal and BOM teardown leave qtyShortfall set, so a returned or
      // disposed request could "claim" the back-order, take the stock, and flip
      // back to In use — after which it could never be returned again.
      const CLAIMABLE: RequestStatus[] = [RequestStatus.IN_USE, RequestStatus.OVERDUE, RequestStatus.YET_TO_ISSUE];
      if (!CLAIMABLE.includes(req.status as RequestStatus)) {
        throw new BadRequestException(`This request is ${req.status.replace(/_/g, ' ').toLowerCase()}, so there is nothing to claim on it.`);
      }
      // Claim the shortfall itself first, conditionally. Two clicks used to both
      // pass the check above and take the stock twice while recording one issue.
      const taken = await tx.componentRequest.updateMany({
        where: { id, qtyShortfall: req.qtyShortfall, status: req.status },
        data: { qtyShortfall: 0 },
      });
      if (taken.count !== 1) {
        throw new ConflictException('This back-order was just claimed — refresh to see it.');
      }
      const item = await tx.inventoryItem.findUnique({ where: { id: req.inventoryItemId } });
      if (!item) throw new NotFoundException('Inventory item no longer exists');

      // Atomic conditional decrement. With consolidated back-orders, multiple
      // users can be linked to one indent; when it arrives they all see the
      // Claim button at roughly the same time. A non-atomic check-then-write
      // would let two users both pass the `stock >= outstanding` read and both
      // try to decrement, oversubscribing the shelf. The conditional
      // updateMany — only succeeds when count >= outstanding — pushes the
      // race resolution down to Postgres. The loser gets a clean
      // ConflictException and is told to refresh.
      // Same binding check as the main issue path — a back-order claim is
      // still stock leaving the shelf against a specific request.
      const claimedFromAllotment = await this.allocation.consume(
        tx, req.inventoryItemId, req.projectId ?? null, outstanding, {
          itemName: item.name, unit: item.unit, projectName: (req as any).project?.name,
        });
      const decResult = await tx.inventoryItem.updateMany({
        where: { id: req.inventoryItemId, stock: { gte: outstanding } },
        data: {
          stock: { decrement: outstanding },
          totalIssued: { increment: outstanding },
        },
      });
      if (decResult.count === 0) {
        const fresh = await tx.inventoryItem.findUnique({
          where: { id: req.inventoryItemId },
          select: { stock: true },
        });
        throw new ConflictException(
          `Stock dropped to ${fresh?.stock ?? 0} while you were claiming — another user beat you to it. Please refresh.`
        );
      }
      const newStock = Number(item.stock) - outstanding;
      // Re-compute status from the freshly-decremented stock (in a separate
      // pass because Prisma doesn't support computed-column updates in the
      // same updateMany).
      await tx.inventoryItem.update({
        where: { id: req.inventoryItemId },
        data: { status: computeStockStatus(newStock) },
      });

      // Status semantics: if this request was queued (qtyIssued=0,
      // status=YET_TO_ISSUE), flip to IN_USE now that they've physically
      // received the item. Compute dueDate at this moment too for temporary
      // loans — the loan period starts when they actually pick it up.
      const wasQueued = Number(req.qtyIssued || 0) === 0;
      let dueDate = req.dueDate;
      if (wasQueued && req.nature === Nature.TEMPORARY) {
        dueDate = this.computeDueDate(new Date(), req.durationValue, req.durationUnit);
      }

      const updated = await tx.componentRequest.update({
        where: { id },
        data: {
          status: RequestStatus.IN_USE,
          qtyIssued: Number(req.qtyIssued || 0) + outstanding,
          qtyFromAllotment: Number(req.qtyFromAllotment ?? 0) + claimedFromAllotment,
          qtyShortfall: 0,
          backorderIndentId: null,
          issuedAt: req.issuedAt || new Date(),
          dueDate,
        },
      });

      await this.inventoryEventService.logEvent(tx, {
        inventoryItemId: req.inventoryItemId,
        eventType: InventoryEventType.STOCK_OUT,
        quantityChange: -outstanding,
        stockAfter: newStock,
        componentRequestId: id,
        performedById: currentUser.id,
        notes: `Back-order claimed — ${outstanding} ${item.unit} issued for ${req.serialNo}`,
      });

      await this.approvalHistory.logAction(tx, 'REQUEST', id, 'BACKORDER_CLAIMED', currentUser.id, `${outstanding} ${item.unit} claimed`);

      // A claimed back-order flips this request to IN_USE — it may be the BOM's
      // last open line. Re-check completion (idempotent; no-op for non-BOM).
      if (updated.bomListId) {
        await this.bomFulfillment.maybeCompleteBom(tx, updated.bomListId, currentUser.id);
      }

      // Tell the requester their back-order arrived and was issued. The sibling
      // issueRequestInTx path notifies on issue; this path (claim) previously
      // didn't, so a requester whose shortfall was claimed on their behalf never
      // heard. Self-claim (requester clicks Claim themselves) needs no ping.
      if (req.createdById !== currentUser.id) {
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'INFO',
          title: `Back-order received — ${req.serialNo}`,
          message: `The ${outstanding} ${item.unit} still owed on ${req.serialNo} (${item.name || 'a component'}) arrived and were issued to you.`,
          relatedEntityId: id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);
      }

      return updated;
    });
  }

  /**
   * User decided they don't need the back-order anymore. Clears the link but
   * leaves the inventory alone — the indent (if still active) will deliver
   * stock to the general inventory pool.
   */
  async declineShortfall(currentUser: AuthenticatedUser, id: string) {
    const req = await this.prisma.componentRequest.findUnique({ where: { id } });
    if (!req) throw new NotFoundException('Request not found');
    if (([UserRole.USER, UserRole.LAB, UserRole.MANAGER, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE] as UserRole[]).includes(currentUser.role) && req.createdById !== currentUser.id) {
      throw new ForbiddenException('Only the requestor can decline their back-order.');
    }
    if (!req.backorderIndentId && (!req.qtyShortfall || Number(req.qtyShortfall) === 0)) {
      throw new BadRequestException('No back-order linked to this request.');
    }
    return this.prisma.componentRequest.update({
      where: { id },
      data: { qtyShortfall: 0, backorderIndentId: null },
    });
  }

  /**
   * Updates the disposition of an issued item (embedded, consumed, damaged, disposed).
   */
  async updateDisposition(currentUser: AuthenticatedUser, id: string, disposition: string, notes?: string) {
    const req = await this.prisma.componentRequest.findUnique({
      where: { id },
      include: { inventoryItem: true },
    });
    if (!req) throw new NotFoundException('Request not found');

    // Ownership / scope check. USER & LAB: own requests only. ADMIN: requests in
    // departments they administer. MANAGER: requests raised by their direct
    // reports. INVENTORY & SUPER_ADMIN stay global (the clerk/org roles that
    // legitimately disposition across departments). Previously only USER/LAB
    // were scoped, so any ADMIN/MANAGER could disposition any dept's request.
    if (([UserRole.USER, UserRole.LAB] as UserRole[]).includes(currentUser.role)) {
      if (req.createdById !== currentUser.id) {
        throw new ForbiddenException('You can only update disposition for your own requests');
      }
    } else if (currentUser.role === UserRole.ADMIN) {
      const adminDeptIds = (currentUser.adminDepartments || []).map((ad: any) => ad.departmentId);
      if (!adminDeptIds.includes(req.departmentId)) {
        throw new ForbiddenException('You can only update disposition for requests in departments you administer.');
      }
    } else if (currentUser.role === UserRole.MANAGER) {
      // Explicit reporting line OR the department subtree — see
      // managerCoversUser. Was a bare link lookup, which stranded anyone
      // in a sub-department with no reporting line.
      const covers = await managerCoversUser(this.prisma, currentUser, req.createdById);
      if (!covers) {
        throw new ForbiddenException('You can only update disposition for requests from your own reports, or from your department and the departments under it.');
      }
    }

    if (!['IN_USE', 'OVERDUE'].includes(req.status)) {
      throw new BadRequestException(`Cannot update disposition for request in ${req.status} state`);
    }

    const validDispositions = ['EMBEDDED', 'CONSUMED', 'DAMAGED', 'DISPOSED', 'LONG_TERM_LOAN'];
    if (!validDispositions.includes(disposition)) {
      throw new BadRequestException(`Invalid disposition: ${disposition}`);
    }

    // Map disposition to request status
    const statusMap: Record<string, RequestStatus> = {
      EMBEDDED: RequestStatus.EMBEDDED,
      CONSUMED: RequestStatus.CONSUMED,
      DISPOSED: RequestStatus.DISPOSED,
      DAMAGED: RequestStatus.DISPOSED,
      LONG_TERM_LOAN: RequestStatus.IN_USE,
    };

    // LONG_TERM_LOAN is the one disposition that stays ACTIVE — the item is
    // still out, just never coming back ("Keeping indefinitely, no return
    // planned"). That made it the one disposition where the return obligation
    // hanging off the row had to be cleared too, and it wasn't:
    //
    //   - `dueDate` is exactly what the overdue sweep reads (status IN_USE AND
    //     dueDate < today, every minute). Marking a TEMPORARY loan with a past
    //     due date as LONG_TERM_LOAN put it back on IN_USE with its stale date
    //     intact, so within a minute the cron flipped it to OVERDUE and mailed
    //     the borrower "please return it" — for an item explicitly recorded as
    //     never returning. Re-marking it just restarted the cycle.
    //
    //   - `nature` has to move with it. Nulling the due date alone would leave
    //     a TEMPORARY row with no due date, which is the state the nature-change
    //     branch in updateRequest refuses to write because it "can never go
    //     overdue and never gets chased — silently broken". LONG_TERM_LOAN means
    //     PERMANENT, so say so; that also drops it out of the Returns desk's
    //     awaitingReturn queue, which is the correct place for it not to be.
    //
    // This mirrors updateRequest's nature -> PERMANENT branch, which fixed the
    // identical nagging loop for the same reason (the lab-coat case).
    const isLongTermLoan = disposition === 'LONG_TERM_LOAN';

    return this.prisma.$transaction(async (tx) => {
      // Conditional update guards against a race with returnRequest() on the
      // same row. Postgres acquires a row-level lock on UPDATE; if a concurrent
      // transaction has already flipped status (e.g. a Returns clerk marked it
      // RETURNED a moment ago), our where-clause won't match and count=0 — we
      // bail before any side effects (event log, totalDisposed bump). Race
      // protection matters once 300+ users are issuing/returning/dispositioning
      // in parallel.
      const guardStates: RequestStatus[] = [RequestStatus.IN_USE, RequestStatus.OVERDUE];
      const result = await tx.componentRequest.updateMany({
        where: { id, status: { in: guardStates } },
        data: {
          status: statusMap[disposition],
          disposition: disposition as ItemDisposition,
          dispositionDate: new Date(),
          dispositionNotes: notes,
          // See the note above statusMap. Clearing both is what actually gets
          // the row out of the overdue sweep and the return queue; the status
          // mapping alone left it looking active and still owed back.
          ...(isLongTermLoan ? { dueDate: null, nature: Nature.PERMANENT } : {}),
        },
      });
      if (result.count === 0) {
        throw new ConflictException(
          'This request was modified by another user — please refresh and try again.'
        );
      }
      const updated = await tx.componentRequest.findUnique({ where: { id } });

      // Log event
      await this.inventoryEventService.logEvent(tx, {
        inventoryItemId: req.inventoryItemId,
        eventType: InventoryEventType.DISPOSITION_CHANGE,
        quantityChange: 0,
        stockAfter: Number(req.inventoryItem.stock),
        componentRequestId: id,
        performedById: currentUser.id,
        disposition: disposition as ItemDisposition,
        notes: notes || `Item marked as ${disposition}`,
      });

      // If disposed/damaged, bump totalDisposed by the *issued* qty — that's
      // what physically left stock. Falling back to qtyRequested only when the
      // row predates partial fulfilment (older rows have no qtyIssued). Using
      // qtyRequested here would inflate the counter by the un-issued portion
      // any time inventory edited the slip before marking issued.
      if (disposition === 'DISPOSED' || disposition === 'DAMAGED') {
        const disposedQty = req.qtyIssued ?? req.qtyRequested;
        await tx.inventoryItem.update({
          where: { id: req.inventoryItemId },
          data: { totalDisposed: { increment: disposedQty } },
        });
      }

      await this.approvalHistory.logAction(tx, 'REQUEST', id, `DISPOSITION_${disposition}`, currentUser.id, notes);

      // Notify the requester that their item's disposition was recorded — this
      // is a terminal state change (CONSUMED/EMBEDDED/DISPOSED) they should see.
      // Only when someone else marked it (e.g. an inventory clerk); self-service
      // disposition by the requester needs no ping. The bulk path loops this
      // method, so batch dispositions inherit the same notification.
      if (req.createdById !== currentUser.id) {
        await this.notifications.createNotification({
          userId: req.createdById,
          type: 'INFO',
          title: `Item marked ${disposition.toLowerCase()} — ${req.serialNo}`,
          message: `${currentUser.name} recorded ${req.inventoryItem?.name || 'your component'} on ${req.serialNo} as ${disposition.toLowerCase()}${notes ? `. Note: ${notes}` : '.'}`
            // Say the obligation is gone. Without this the borrower's only
            // signal is the overdue nagging stopping, which is indistinguishable
            // from the reminder being broken. The leading full stop is
            // conditional because the `notes` branch above doesn't end in one,
            // so every other disposition's message stays byte-identical.
            + (isLongTermLoan ? `${notes ? '.' : ''} It no longer needs to be returned.` : ''),
          relatedEntityId: id,
          relatedEntityType: 'COMPONENT_REQUEST',
        }, tx);
      }

      return updated;
    });
  }

  /**
   * Bulk wrapper around updateDisposition. BEST-EFFORT, mirroring
   * bulkInitiateReturn: loops the single-item path so each row keeps its
   * ownership check, IN_USE/OVERDUE status guard, inventory event,
   * totalDisposed bump and audit log. A bad disposition VALUE fails the whole
   * call up-front (it's a UI/programming error, identical for every row — no
   * point reporting it N times); per-row conditions (not the caller's, already
   * terminal, concurrent change) are collected into `failed`. BOM-spawned
   * ComponentRequests are ordinary requests, so they're dispositioned the same
   * way as standalone ones.
   */
  async bulkUpdateDisposition(
    currentUser: AuthenticatedUser,
    ids: string[],
    disposition: string,
    notes?: string,
  ): Promise<{ succeeded: string[]; failed: { id: string; reason: string }[] }> {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (unique.length === 0) throw new BadRequestException('No requests selected.');
    if (unique.length > 100) throw new BadRequestException('Too many requests selected at once (max 100).');

    const validDispositions = ['EMBEDDED', 'CONSUMED', 'DAMAGED', 'DISPOSED', 'LONG_TERM_LOAN'];
    if (!validDispositions.includes(disposition)) {
      throw new BadRequestException(`Invalid disposition: ${disposition}`);
    }

    const succeeded: string[] = [];
    const failed: { id: string; reason: string }[] = [];
    // Bounded-concurrency batches instead of strictly one-at-a-time. Each item
    // still runs its OWN transaction (ownership check + inventory event +
    // totalDisposed bump + audit stay per-row and error-isolated via
    // allSettled), but up to BATCH run in parallel — so N items cost ~N/BATCH
    // round-trips, not N. BATCH is deliberately small so we never exceed the
    // Prisma connection pool (100-item cap ÷ 8-wide ⇒ ≤8 concurrent txns).
    const BATCH = 8;
    for (let i = 0; i < unique.length; i += BATCH) {
      const slice = unique.slice(i, i + BATCH);
      const results = await Promise.allSettled(
        slice.map((id) => this.updateDisposition(currentUser, id, disposition, notes)),
      );
      results.forEach((r, idx) => {
        if (r.status === 'fulfilled') succeeded.push(slice[idx]);
        else failed.push({ id: slice[idx], reason: (r.reason as any)?.message || 'Failed to record disposition' });
      });
    }
    return { succeeded, failed };
  }
}

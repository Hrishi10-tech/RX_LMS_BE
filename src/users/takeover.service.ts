import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { ApprovalHistoryService } from '../approval-history';
import { NotificationsService } from '../notifications/notifications.service';
import { managersCoveringUser } from '../common/utils/manager-scope.util';
import { departmentAdminIds } from '../common/utils/department-admins.util';
import { IndentsService } from '../indents/indents.service';
import {
  CANCELLABLE_STATUSES, ESCALATE_ROLE, OPEN_STATUSES, TAKEOVER_KINDS, TakeoverKind, escalationDue, offerEntityType, pickOfferees,
} from './takeover.util';

/** One open item of a deactivated person, in the shape every step below reads. */
type OpenItem = {
  kind: TakeoverKind;
  id: string;
  serialNo: string;
  label: string;
  status: string;
  departmentId: string;
  ownerId: string;
  ownerName: string;
  ownerDeactivatedAt: Date | null;
  responsibleIds: string[];
};

/** Audit-trail action that marks an item as already escalated. */
const ESCALATED = 'TAKEOVER_ESCALATED';
/** Notification type of the team's per-person notice; it opens the Notifications page. */
const ESCALATION_ENTITY = 'TAKEOVER_ESCALATION';
const noOwnerTitle = (ownerName: string) => `${ownerName}'s work needs an owner`;

const OWNER = { select: { id: true, name: true, isActive: true, deactivatedAt: true, deletedAt: true } } as const;

/** Gone = deactivated or deleted. A deleted account stays isActive, so both are asked. */
const GONE = { OR: [{ isActive: false }, { deletedAt: { not: null } }] };

/**
 * A deactivated person's open indents, requests and BOMs, offered to the
 * people who can carry them on — see takeover.util for the rules.
 */
@Injectable()
export class TakeoverService {
  private readonly logger = new Logger(TakeoverService.name);

  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
    private approvalHistory: ApprovalHistoryService,
    private indents: IndentsService,
  ) {}

  /** Open items whose owner is deactivated (optionally one owner's only). */
  private async openItemsOfInactive(ownerId?: string): Promise<OpenItem[]> {
    const owner = ownerId ? { id: ownerId, ...GONE } : GONE;
    const [indents, requests, boms] = await Promise.all([
      this.prisma.indent.findMany({
        where: { status: { in: OPEN_STATUSES.INDENT as any }, createdBy: owner },
        select: {
          id: true, serialNo: true, status: true, departmentId: true, createdBy: OWNER,
          items: { select: { name: true }, take: 1 }, responsiblePersons: { select: { userId: true } },
        },
      }),
      this.prisma.componentRequest.findMany({
        where: { status: { in: OPEN_STATUSES.REQUEST as any }, createdBy: owner },
        select: {
          id: true, serialNo: true, status: true, departmentId: true, createdBy: OWNER,
          inventoryItem: { select: { name: true } }, responsiblePersons: { select: { userId: true } },
        },
      }),
      this.prisma.bomList.findMany({
        where: { status: { in: OPEN_STATUSES.BOM as any }, createdBy: owner },
        select: {
          id: true, serialNo: true, name: true, status: true, departmentId: true, createdBy: OWNER,
          responsiblePersons: { select: { userId: true } },
        },
      }),
    ]);
    const base = (kind: TakeoverKind, r: any, label: string): OpenItem => ({
      kind, id: r.id, serialNo: r.serialNo, label, status: String(r.status), departmentId: r.departmentId,
      ownerId: r.createdBy.id, ownerName: r.createdBy.name, ownerDeactivatedAt: r.createdBy.deactivatedAt ?? r.createdBy.deletedAt,
      responsibleIds: r.responsiblePersons.map((p: { userId: string }) => p.userId),
    });
    return [
      ...indents.map((r) => base('INDENT', r, r.items[0]?.name ?? 'indent')),
      ...requests.map((r) => base('REQUEST', r, r.inventoryItem?.name ?? 'request')),
      ...boms.map((r) => base('BOM', r, r.name ?? 'BOM')),
    ];
  }

  /** Responsible persons → manager(s) → department admins: the first group that has anyone active. */
  private async offerees(client: any, item: OpenItem): Promise<string[]> {
    const activeResponsible = item.responsibleIds.length
      ? (await client.user.findMany({
          where: { id: { in: item.responsibleIds }, isActive: true, deletedAt: null },
          select: { id: true },
        })).map((u: { id: string }) => u.id)
      : [];
    if (pickOfferees(item.ownerId, [activeResponsible]).length) return pickOfferees(item.ownerId, [activeResponsible]);
    const managers = await managersCoveringUser(client, item.ownerId);
    if (pickOfferees(item.ownerId, [managers]).length) return pickOfferees(item.ownerId, [managers]);
    return pickOfferees(item.ownerId, [await departmentAdminIds(client, item.departmentId)]);
  }

  /** Called right after a deactivation. Best-effort: never fails the deactivation. */
  async offerOnDeactivation(ownerId: string): Promise<void> {
    try {
      const nobody: OpenItem[] = [];
      for (const item of await this.openItemsOfInactive(ownerId)) {
        const to = await this.offerees(this.prisma, item);
        if (!to.length) {
          nobody.push(item);
          continue;
        }
        await this.notifications.createManyNotifications(to.map((userId) => ({
          userId,
          type: 'WARNING' as const,
          title: `Take over ${item.serialNo}?`,
          message: `${item.ownerName} was deactivated. ${item.serialNo} (${item.label}) needs an owner to keep moving — `
            + 'take it over from your Notifications page. The first to take it becomes the owner.',
          relatedEntityId: item.id,
          relatedEntityType: offerEntityType(item.kind),
        })));
      }
      await this.escalate(nobody, 'there is nobody to offer it to');
    } catch (e) {
      this.logger.error(`Take-over offers for ${ownerId} failed: ${(e as Error)?.message || e}`);
    }
  }

  /**
   * Procurement (indents) / Inventory (requests, BOMs): these items have no
   * owner. Each item is escalated once (marked in the audit trail), and the
   * team gets ONE notice per deactivated person, not one per item — a person
   * with thirty open requests, or everyone deactivated before take-over
   * existed on the first morning after a deploy, would otherwise bury the
   * team in identical cards. The Notifications page lists the items.
   */
  private async escalate(items: OpenItem[], why: string): Promise<void> {
    if (!items.length) return;
    const done = new Set((await this.prisma.approvalHistory.findMany({
      where: { entityId: { in: items.map((i) => i.id) }, action: ESCALATED },
      select: { entityId: true },
    })).map((r) => r.entityId));
    const groups = new Map<string, OpenItem[]>();
    for (const item of items.filter((i) => !done.has(i.id))) {
      const key = `${item.ownerId}|${ESCALATE_ROLE[item.kind]}`;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }
    for (const group of groups.values()) {
      const { ownerId, ownerName, kind } = group[0];
      const team = await this.prisma.user.findMany({
        where: { role: ESCALATE_ROLE[kind], isActive: true, deletedAt: null },
        select: { id: true },
      });
      if (!team.length) continue; // not marked, so the next run tries again
      const serials = group.map((i) => i.serialNo);
      const list = serials.length > 8 ? `${serials.slice(0, 8).join(', ')} and ${serials.length - 8} more` : serials.join(', ');
      await this.notifications.createManyNotifications(team.map((u) => ({
        userId: u.id,
        type: 'WARNING' as const,
        title: noOwnerTitle(ownerName),
        message: `${ownerName} was deactivated and ${list} ${group.length === 1 ? 'has' : 'have'} no owner — ${why}. `
          + 'From your Notifications page, take each one over, hand it to someone, or cancel it if nothing has moved yet.',
        relatedEntityId: ownerId,
        relatedEntityType: ESCALATION_ENTITY,
      })));
      await this.prisma.approvalHistory.createMany({
        data: group.map((i) => ({
          entityType: i.kind === 'INDENT' ? 'INDENT' : i.kind === 'REQUEST' ? 'REQUEST' : 'BOM_LIST',
          entityId: i.id, action: ESCALATED, performedById: null,
          notes: `No owner after ${ownerName} was deactivated — ${why}. ${ESCALATE_ROLE[kind] === 'PROCUREMENT' ? 'Procurement' : 'Inventory'} told.`,
        })),
      });
    }
  }

  /** Drop the team's notice about a person once none of their items is waiting any more. */
  private async clearNoticeIfDone(ownerId: string): Promise<void> {
    if ((await this.openItemsOfInactive(ownerId)).length) return;
    await this.prisma.notification.deleteMany({ where: { relatedEntityId: ownerId, relatedEntityType: ESCALATION_ENTITY } });
  }

  /** Daily: offers nobody has taken within TAKEOVER_ESCALATE_DAYS → Procurement / Inventory. */
  @Cron(CronExpression.EVERY_DAY_AT_9AM)
  async escalateUntaken(now = new Date()): Promise<void> {
    try {
      const due = (await this.openItemsOfInactive()).filter((item) => escalationDue(item.ownerDeactivatedAt, now));
      await this.escalate(due, 'nobody took it over');
    } catch (e) {
      this.logger.error(`Take-over escalation failed: ${(e as Error)?.message || e}`);
    }
  }

  /**
   * The team an item escalates to (Procurement for indents, Inventory for
   * requests and BOMs) can take it or hand it to any active person — once
   * there is nobody to offer it to, or nobody took it in time. Not the Super
   * Admin: owner, 28 Oct.
   */
  private canAssign(currentUser: AuthenticatedUser, item: OpenItem, offerees: string[], now = new Date()): boolean {
    return currentUser.role === ESCALATE_ROLE[item.kind]
      && (offerees.length === 0 || escalationDue(item.ownerDeactivatedAt, now));
  }

  /** The open items the caller is offered right now, or may hand on. */
  async listMine(currentUser: AuthenticatedUser) {
    const mine = [];
    for (const item of await this.openItemsOfInactive()) {
      const to = await this.offerees(this.prisma, item);
      const canAssign = this.canAssign(currentUser, item, to);
      if (to.includes(currentUser.id) || canAssign) {
        const { responsibleIds: _r, ownerDeactivatedAt: _d, ...shown } = item;
        mine.push({ ...shown, canAssign, canCancel: canAssign && CANCELLABLE_STATUSES[item.kind].includes(item.status) });
      }
    }
    return { items: mine };
  }

  private async openItemFor(kind: string, id: string): Promise<OpenItem> {
    if (!TAKEOVER_KINDS.includes(kind as TakeoverKind)) throw new NotFoundException('Nothing to take over');
    const item = (await this.openItemsOfInactiveById(kind as TakeoverKind, id));
    if (!item) throw new ConflictException('This no longer needs taking over — it already has an active owner, or it is closed.');
    return item;
  }

  /** The caller takes the item over. First to take it wins. */
  async takeOver(currentUser: AuthenticatedUser, kind: string, id: string) {
    const item = await this.openItemFor(kind, id);
    const to = await this.offerees(this.prisma, item);
    if (!to.includes(currentUser.id) && !this.canAssign(currentUser, item, to)) {
      throw new ForbiddenException('This was not offered to you.');
    }
    await this.transfer(item, currentUser, currentUser.id, `${currentUser.name} took over ${item.serialNo} from ${item.ownerName} (deactivated).`);
    await this.clearNoticeIfDone(item.ownerId);
    return { kind: item.kind, id, serialNo: item.serialNo };
  }

  /** Procurement / Inventory hands the item to any active person. */
  async assign(currentUser: AuthenticatedUser, kind: string, id: string, toUserId: string) {
    const item = await this.openItemFor(kind, id);
    if (!this.canAssign(currentUser, item, await this.offerees(this.prisma, item))) {
      throw new ForbiddenException('Only the team this was escalated to can hand it on, once nobody else can take it.');
    }
    const target = toUserId
      ? await this.prisma.user.findFirst({ where: { id: toUserId, isActive: true, deletedAt: null }, select: { id: true, name: true } })
      : null;
    if (!target) throw new BadRequestException('Pick an active person to hand it to.');
    if (target.id === item.ownerId) throw new BadRequestException(`${item.ownerName} is the one who was deactivated.`);
    await this.transfer(item, currentUser, target.id, `${currentUser.name} handed ${item.serialNo} to ${target.name}; it was ${item.ownerName}'s (deactivated).`);
    await this.clearNoticeIfDone(item.ownerId);
    if (target.id !== currentUser.id) {
      await this.notifications.createNotification({
        userId: target.id,
        type: 'INFO' as any,
        title: `${item.serialNo} is now yours`,
        message: `${currentUser.name} handed you ${item.serialNo} (${item.label}). It was ${item.ownerName}'s, who was deactivated.`,
        relatedEntityId: item.id,
        relatedEntityType: item.kind === 'INDENT' ? 'INDENT' : item.kind === 'REQUEST' ? 'COMPONENT_REQUEST' : 'BOM_LIST',
      }).catch(() => undefined);
    }
    return { kind: item.kind, id, serialNo: item.serialNo, ownerId: target.id };
  }

  /**
   * Procurement / Inventory closes an item nobody will carry on — only while
   * nothing has moved (CANCELLABLE_STATUSES). The record and its history stay.
   */
  async cancel(currentUser: AuthenticatedUser, kind: string, id: string, reason: string) {
    const item = await this.openItemFor(kind, id);
    if (!this.canAssign(currentUser, item, await this.offerees(this.prisma, item))) {
      throw new ForbiddenException('Only the team this was escalated to can cancel it, once nobody else can take it.');
    }
    const why = String(reason ?? '').trim();
    if (!why) throw new BadRequestException('Give a reason — it is kept on the record.');
    const moved = () => new ConflictException(
      `${item.serialNo} is already under way, so it can only be handed to someone, who then finishes or closes it.`,
    );
    if (!CANCELLABLE_STATUSES[item.kind].includes(item.status)) throw moved();
    const note = `Cancelled — ${item.ownerName} was deactivated and nobody took it over. Reason: ${why}`;

    if (item.kind === 'INDENT') {
      // Partly paid while still AWAITING_PAYMENT counts as moved.
      const paid = await this.prisma.vendorOrder.count({ where: { indentId: id, status: { notIn: ['AWAITING_PAYMENT', 'CANCELLED'] as any } } });
      if (paid > 0) throw moved();
      // The indent's own cancel, so vendor orders, the status log and every
      // notice behave exactly as when Procurement cancels from the Indents page.
      await this.indents.updateStatus(currentUser, id, { status: 'CANCELLED', cancellationReason: note } as any);
    } else if (item.kind === 'REQUEST') {
      let backorder: { serialNo: string } | null = null;
      await this.prisma.$transaction(async (tx: any) => {
        const req = await tx.componentRequest.findFirst({ where: { id }, select: { backorderIndent: { select: { serialNo: true } } } });
        backorder = req?.backorderIndent ?? null;
        // Nothing issued: qtyIssued is NULL on a request nothing left the store for.
        const { count } = await tx.componentRequest.updateMany({
          where: { id, createdById: item.ownerId, status: { in: CANCELLABLE_STATUSES.REQUEST as any }, OR: [{ qtyIssued: null }, { qtyIssued: { lte: 0 } }] },
          data: {
            status: 'REJECTED', approvedById: currentUser.id, approvedAt: new Date(),
            rejectionReason: note, qtyShortfall: 0, backorderIndentId: null,
          },
        });
        if (count === 0) throw moved();
        await this.approvalHistory.logAction(tx, 'REQUEST', id, 'REJECTED', currentUser.id, note);
      });
      // A purchase raised for it keeps going unless Procurement stops it (owner, 28 Oct).
      if (backorder) {
        const buyers = await this.prisma.user.findMany({ where: { role: 'PROCUREMENT', isActive: true, deletedAt: null }, select: { id: true } });
        await this.notifications.createManyNotifications(buyers.map((u) => ({
          userId: u.id,
          type: 'WARNING' as const,
          title: `${item.serialNo} cancelled — check ${backorder!.serialNo}`,
          message: `${item.serialNo} (${item.label}) was cancelled: ${item.ownerName} was deactivated and nobody took it over. `
            + `${backorder!.serialNo} was raised to buy for it; decide whether it is still needed.`,
          relatedEntityId: id,
          relatedEntityType: 'COMPONENT_REQUEST',
        })));
      }
    } else {
      await this.prisma.$transaction(async (tx: any) => {
        const { count } = await tx.bomList.updateMany({
          where: { id, createdById: item.ownerId, status: { in: CANCELLABLE_STATUSES.BOM as any } },
          data: { status: 'REJECTED', rejectedById: currentUser.id, rejectedAt: new Date(), rejectionReason: note, rejectionStage: 'TAKEOVER' },
        });
        if (count === 0) throw moved();
        await this.approvalHistory.logAction(tx, 'BOM_LIST', id, 'REJECTED', currentUser.id, note);
      });
    }

    // Nothing left to take over.
    await this.prisma.notification.deleteMany({
      where: { relatedEntityId: id, relatedEntityType: offerEntityType(item.kind) },
    });
    await this.clearNoticeIfDone(item.ownerId);
    return { kind: item.kind, id, serialNo: item.serialNo, cancelled: true };
  }

  /** Reactivated: their items have an owner again, so the offers and the team's notice go. */
  async withdrawOffers(ownerId: string): Promise<void> {
    try {
      const [indents, requests, boms] = await Promise.all([
        this.prisma.indent.findMany({ where: { createdById: ownerId, status: { in: OPEN_STATUSES.INDENT as any } }, select: { id: true } }),
        this.prisma.componentRequest.findMany({ where: { createdById: ownerId, status: { in: OPEN_STATUSES.REQUEST as any } }, select: { id: true } }),
        this.prisma.bomList.findMany({ where: { createdById: ownerId, status: { in: OPEN_STATUSES.BOM as any } }, select: { id: true } }),
      ]);
      await this.prisma.notification.deleteMany({ where: { relatedEntityId: ownerId, relatedEntityType: ESCALATION_ENTITY } });
      const rows = [...indents, ...requests, ...boms];
      if (!rows.length) return;
      await this.prisma.notification.deleteMany({
        where: { relatedEntityId: { in: rows.map((r) => r.id) }, relatedEntityType: { in: TAKEOVER_KINDS.map(offerEntityType) } },
      });
    } catch (e) {
      this.logger.error(`Withdrawing take-over offers for ${ownerId} failed: ${(e as Error)?.message || e}`);
    }
  }

  private async transfer(item: OpenItem, actor: AuthenticatedUser, newOwnerId: string, note: string): Promise<void> {
    const id = item.id;
    await this.prisma.$transaction(async (tx: any) => {
      const where = { id, createdById: item.ownerId };
      const data = { createdById: newOwnerId };
      const { count } = item.kind === 'INDENT' ? await tx.indent.updateMany({ where, data })
        : item.kind === 'REQUEST' ? await tx.componentRequest.updateMany({ where, data })
        : await tx.bomList.updateMany({ where, data });
      if (count === 0) throw new ConflictException('Someone else has just taken this over.');

      // The previous owner stays on it as a responsible person, so it is still
      // in their view if they come back; the new owner is the owner, not also
      // "responsible".
      if (item.kind === 'INDENT') {
        await tx.indentResponsiblePerson.deleteMany({ where: { indentId: id, userId: newOwnerId } });
        await tx.indentResponsiblePerson.upsert({
          where: { indentId_userId: { indentId: id, userId: item.ownerId } },
          update: {}, create: { indentId: id, userId: item.ownerId },
        });
      } else if (item.kind === 'REQUEST') {
        await tx.requestResponsiblePerson.deleteMany({ where: { requestId: id, userId: newOwnerId } });
        await tx.requestResponsiblePerson.upsert({
          where: { requestId_userId: { requestId: id, userId: item.ownerId } },
          update: {}, create: { requestId: id, userId: item.ownerId },
        });
      } else {
        await tx.bomListResponsiblePerson.deleteMany({ where: { bomListId: id, userId: newOwnerId } });
        await tx.bomListResponsiblePerson.upsert({
          where: { bomListId_userId: { bomListId: id, userId: item.ownerId } },
          update: {}, create: { bomListId: id, userId: item.ownerId },
        });
      }
      await this.approvalHistory.logAction(
        tx, item.kind === 'INDENT' ? 'INDENT' : item.kind === 'REQUEST' ? 'REQUEST' : 'BOM_LIST', id, 'TAKEN_OVER',
        actor.id, note,
      );
      // The other offers are now moot.
      await tx.notification.deleteMany({ where: { relatedEntityId: id, relatedEntityType: offerEntityType(item.kind) } });
    });
  }

  private async openItemsOfInactiveById(kind: TakeoverKind, id: string): Promise<OpenItem | undefined> {
    return (await this.openItemsOfInactive()).find((i) => i.kind === kind && i.id === id);
  }
}

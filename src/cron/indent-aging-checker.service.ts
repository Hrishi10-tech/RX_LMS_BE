import { fmtDateIST, startOfDayIST } from '../common/utils/ist-day.util';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient, NotificationType, UserRole } from '@prisma/client';
import { NotificationsService } from '../notifications';
import { SAFE_USER_SELECT } from '../common/utils/safe-user-select.util';
import { fmtMoney } from '../common/utils/money.util';

@Injectable()
export class IndentAgingCheckerService {
  private readonly logger = new Logger(IndentAgingCheckerService.name);

  constructor(
    private prisma: PrismaClient,
    private notificationsService: NotificationsService,
  ) {}

  /**
   * Runs daily: checks for finance payment delays, delivery overdue, and stale indents.
   */
  @Cron(CronExpression.EVERY_DAY_AT_8AM)  // Scheduled entry points are wrapped so a single bad row can't take the job
  // down. An unhandled rejection here surfaces as an obscure scheduler error and
  // — worse — the run does nothing, silently, with nobody told the job stopped
  // working. Log it and let the next tick try again.

  async checkIndentAging() {
    try {
      this.logger.log('Running indent aging check...');

      await this.checkFinanceDelays();
      await this.checkDeliveryOverdue();
      await this.checkStaleIndents();

      this.logger.log('Indent aging check complete.');
  
    } catch (e) {
      this.logger.error(`Scheduled indent-aging check failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }

  /**
   * AWAITING_PAYMENT for more than 2 days → remind finance (admins) and notify procurement.
   */
  private async checkFinanceDelays() {
    const twoDaysAgo = new Date();
    twoDaysAgo.setDate(twoDaysAgo.getDate() - 2);

    const stuckAtFinance = await this.prisma.indent.findMany({
      where: {
        status: 'AWAITING_PAYMENT',
        holderSince: { lt: twoDaysAgo },
      },
      include: { department: true, createdBy: { select: SAFE_USER_SELECT } },
    });

    if (stuckAtFinance.length === 0) return;
    this.logger.log(`Found ${stuckAtFinance.length} indents stuck at finance.`);

    // Get finance users (they handle payments)
    const financeUsers = await this.prisma.user.findMany({
      where: { role: UserRole.FINANCE, isActive: true, deletedAt: null },
      select: { id: true },
    });

    // Get procurement users
    const procUsers = await this.prisma.user.findMany({
      where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null },
      select: { id: true },
    });

    // Accumulate every recipient row across all stuck indents, then insert in
    // ONE createMany instead of (finance + procurement + 1) inserts per indent.
    const rows: any[] = [];
    for (const indent of stuckAtFinance) {
      const days = Math.ceil((Date.now() - new Date(indent.holderSince!).getTime()) / 86400000);

      // Notify finance users
      for (const fin of financeUsers) {
        rows.push({
          userId: fin.id,
          type: NotificationType.WARNING,
          title: `Payment still pending — ${indent.serialNo}`,
          message: `${indent.serialNo} (${fmtMoney(indent.grandTotal, indent.currency)}) has been waiting to be paid for ${days} days. Raised by ${indent.createdBy.name}.`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        });
      }

      // Notify procurement that it's still stuck
      for (const proc of procUsers) {
        rows.push({
          userId: proc.id,
          type: NotificationType.INFO,
          title: `Still waiting on payment — ${indent.serialNo}`,
          message: `${indent.serialNo} (${fmtMoney(indent.grandTotal, indent.currency)}) still hasn't been paid by Finance after ${days} days.`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        });
      }

      // Notify the requestor so they know it's not procurement's fault
      rows.push({
        userId: indent.createdById,
        type: NotificationType.INFO,
        title: `Waiting on Finance — ${indent.serialNo}`,
        message: `With Finance for ${days} days now. This isn't a procurement holdup.`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      });

      this.logger.log(`Finance reminder sent for ${indent.serialNo} (${days} days).`);
    }
    await this.notificationsService.createManyNotifications(rows);
  }

  /**
   * ORDERED / IN_TRANSIT / PARTIALLY_RECEIVED past expectedDeliveryDate → alert
   * procurement. Partial indents still have shipments out with other vendors,
   * so they can be overdue on the items that haven't landed yet.
   */
  private async checkDeliveryOverdue() {
    const today = new Date();
    // Late means "the due DAY has passed" in India time. Comparing with the
    // current instant flagged a delivery due today as a day late as soon as
    // this ran (13:30 IST), because a date-only ETA is stored at 00:00 UTC.
    const todayIST = startOfDayIST(today);

    const overdueDeliveries = await this.prisma.indent.findMany({
      where: {
        status: { in: ['ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'] },
        expectedDeliveryDate: { lt: todayIST },
      },
      include: { createdBy: { select: SAFE_USER_SELECT } },
    });

    if (overdueDeliveries.length === 0) return;
    this.logger.log(`Found ${overdueDeliveries.length} overdue deliveries.`);

    const procUsers = await this.prisma.user.findMany({
      where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null },
      select: { id: true },
    });

    const rows: any[] = [];
    for (const indent of overdueDeliveries) {
      const days = Math.round((todayIST.getTime() - startOfDayIST(new Date(indent.expectedDeliveryDate!)).getTime()) / 86400000);

      for (const proc of procUsers) {
        rows.push({
          userId: proc.id,
          type: NotificationType.OVERDUE,
          title: `Delivery overdue — ${indent.serialNo}`,
          message: `${indent.serialNo} from ${indent.vendorName || 'the vendor'} was expected ${fmtDateIST(indent.expectedDeliveryDate)} — it's now ${days} days late.`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        });
      }

      // Also notify the requestor
      rows.push({
        userId: indent.createdById,
        type: NotificationType.WARNING,
        title: `Delivery running late — ${indent.serialNo}`,
        message: `${days} days late — was due ${fmtDateIST(indent.expectedDeliveryDate)}. Procurement is chasing it.`,
        relatedEntityId: indent.id,
        relatedEntityType: 'INDENT',
      });

      this.logger.log(`Delivery overdue alert for ${indent.serialNo} (${days} days late).`);
    }
    await this.notificationsService.createManyNotifications(rows);
  }

  /**
   * Any indent stuck in the same stage for more than 5 days → notify procurement.
   */
  private async checkStaleIndents() {
    const fiveDaysAgo = new Date();
    fiveDaysAgo.setDate(fiveDaysAgo.getDate() - 5);

    const staleIndents = await this.prisma.indent.findMany({
      where: {
        status: { notIn: ['RECEIVED', 'REJECTED', 'CANCELLED', 'PENDING'] },
        holderSince: { lt: fiveDaysAgo },
      },
      include: { createdBy: { select: SAFE_USER_SELECT } },
    });

    if (staleIndents.length === 0) return;
    this.logger.log(`Found ${staleIndents.length} stale indents.`);

    const procUsers = await this.prisma.user.findMany({
      where: { role: UserRole.PROCUREMENT, isActive: true, deletedAt: null },
      select: { id: true },
    });

    const rows: any[] = [];
    for (const indent of staleIndents) {
      const days = Math.ceil((Date.now() - new Date(indent.holderSince!).getTime()) / 86400000);

      // Only notify procurement — they need to push things forward
      for (const proc of procUsers) {
        rows.push({
          userId: proc.id,
          type: NotificationType.WARNING,
          title: `Indent stuck — ${indent.serialNo}`,
          message: `Sitting at "${indent.status.replace(/_/g, ' ').toLowerCase()}" for ${days} days, with ${indent.currentHolder || 'no one assigned'}.`,
          relatedEntityId: indent.id,
          relatedEntityType: 'INDENT',
        });
      }

      this.logger.log(`Stale alert for ${indent.serialNo} — ${indent.status} for ${days} days.`);
    }
    await this.notificationsService.createManyNotifications(rows);
  }
}

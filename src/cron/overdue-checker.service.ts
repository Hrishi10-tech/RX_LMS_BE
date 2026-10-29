import { fmtDateIST } from '../common/utils/ist-day.util';
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient, RequestStatus, NotificationType } from '@prisma/client';
import { NotificationsService } from '../notifications';

@Injectable()
export class OverdueCheckerService {
  private readonly logger = new Logger(OverdueCheckerService.name);

  constructor(
    private prisma: PrismaClient,
    private notificationsService: NotificationsService,
  ) {}

  // Runs every minute so hour-/minute-granularity durations flip to OVERDUE
  // promptly (not just at midnight). The query is a single indexed lookup
  // (ComponentRequest_status_dueDate_idx) and self-dedups — the status filter
  // excludes rows already flipped — so re-running each minute is cheap and
  // idempotent. Routine "nothing to do" runs log at debug to avoid 1440
  // log lines/day; only actual flips log at info.
  @Cron(CronExpression.EVERY_MINUTE)  // Scheduled entry points are wrapped so a single bad row can't take the job
  // down. An unhandled rejection here surfaces as an obscure scheduler error and
  // — worse — the run does nothing, silently, with nobody told the job stopped
  // working. Log it and let the next tick try again.

  async handleOverdueItems() {
    try {
      this.logger.debug('Running overdue check...');
      const today = new Date();

      const overdueRequests = await this.prisma.componentRequest.findMany({
        where: {
          status: RequestStatus.IN_USE,
          dueDate: { lt: today },
        },
        include: { inventoryItem: true },
      });

      if (overdueRequests.length === 0) {
        this.logger.debug('No overdue items found.');
        return;
      }

      const ids = overdueRequests.map((req) => req.id);

      // ONE transaction for the whole sweep instead of N (this fires EVERY
      // MINUTE, so per-row $transaction churn is pure overhead): a single
      // updateMany to flip the statuses, one bulk notification fan-out, one bulk
      // audit insert. The `status: IN_USE` guard on updateMany keeps the flip
      // idempotent + race-safe — a row another path already moved out of IN_USE
      // in the sub-second window since the findMany simply isn't re-flipped.
      const flipped = await this.prisma.$transaction(async (tx) => {
        const res = await tx.componentRequest.updateMany({
          where: { id: { in: ids }, status: RequestStatus.IN_USE },
          data: { status: RequestStatus.OVERDUE },
        });

        await this.notificationsService.createManyNotifications(
          overdueRequests.map((req) => ({
            userId: req.createdById,
            type: NotificationType.OVERDUE,
            title: `Item overdue — ${req.serialNo}`,
            message: `${(req.inventoryItem?.name ?? 'Item')} is past its return date — please return it.`,
            relatedEntityId: req.id,
            relatedEntityType: 'REQUEST',
          })),
          tx,
        );

        // performedById is null: this is an automated sweep, not a human action.
        // (A non-user sentinel like 'SYSTEM' violates the performedBy FK and
        // rolls back the whole sweep — so nothing would ever go OVERDUE.)
        // Bulk-insert mirrors the per-row approvalHistory.logAction create.
        await tx.approvalHistory.createMany({
          data: overdueRequests.map((req) => ({
            entityType: 'REQUEST',
            entityId: req.id,
            action: 'MARKED_OVERDUE',
            performedById: null,
            notes: 'Automatically marked overdue by CRON job.',
          })),
        });

        return res.count;
      });

      this.logger.log(`Marked ${flipped} request(s) as OVERDUE.`);
  
    } catch (e) {
      this.logger.error(`Scheduled overdue check failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)  // Scheduled entry points are wrapped so a single bad row can't take the job
  // down. An unhandled rejection here surfaces as an obscure scheduler error and
  // — worse — the run does nothing, silently, with nobody told the job stopped
  // working. Log it and let the next tick try again.

  async handleDueSoonItems() {
    try {
      this.logger.log('Running daily due-soon check...');
      const today = new Date();
      const threeDaysFromNow = new Date();
      threeDaysFromNow.setDate(today.getDate() + 3);

      const dueSoonRequests = await this.prisma.componentRequest.findMany({
        where: {
          status: RequestStatus.IN_USE,
          dueDate: { gte: today, lte: threeDaysFromNow },
        },
        include: { inventoryItem: true },
      });

      await this.notificationsService.createManyNotifications(
        dueSoonRequests.map((req) => ({
          userId: req.createdById,
          type: NotificationType.DUE_SOON,
          title: `Item due soon — ${req.serialNo}`,
          message: `${(req.inventoryItem?.name ?? 'Item')} is due back ${fmtDateIST(req.dueDate)}.`,
          relatedEntityId: req.id,
          relatedEntityType: 'REQUEST',
        })),
      );
      this.logger.log(`Sent ${dueSoonRequests.length} DUE_SOON notification(s).`);
  
    } catch (e) {
      this.logger.error(`Scheduled due-soon check failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }
}

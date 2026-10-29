import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient, NotificationType, UserRole, AssetCondition } from '@prisma/client';
import { NotificationsService } from '../notifications';
import { startOfDayIST } from '../common/utils/ist-day.util';

// A sold or scrapped asset needs no service and has no warranty worth chasing.
// Both checks, as the depreciation poster does: assets marked DISPOSED by hand
// before the disposal endpoint existed have a null disposedAt.
const NOT_DISPOSED = { disposedAt: null, condition: { not: AssetCondition.DISPOSED } };

/**
 * Fixed-asset maintenance + warranty reminders. Daily cron.
 *
 * Maintenance cadence:
 *   14 days before nextMaintenanceDueAt → ONE notification (dedup via notifiedMaintenance14DaysBefore)
 *   7 days before                       → ONE notification (dedup via notifiedMaintenance7DaysBefore)
 *   On/after due day                    → fires EVERY run until the custodian logs maintenance
 *
 * Warranty cadence:
 *   30 days before warrantyExpiresAt → ONE notification (dedup via notifiedWarranty30DaysBefore)
 *   7 days before                    → ONE notification (dedup via notifiedWarranty7DaysBefore)
 *
 * Recipients per asset:
 *   - custodian (if a user)
 *   - all FINANCE + ASSOCIATE_FINANCE users (sign-off on the asset register)
 *   - all INVENTORY clerks (they perform the maintenance day-to-day)
 *
 * Mark-Maintenance-Done (logMaintenance in FixedAssetsService) resets
 * the maintenance flags so the next cycle reminds fresh.
 */
@Injectable()
export class AssetMaintenanceReminderService {
  private readonly logger = new Logger(AssetMaintenanceReminderService.name);

  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_8AM)  // Scheduled entry points are wrapped so a single bad row can't take the job
  // down. An unhandled rejection here surfaces as an obscure scheduler error and
  // — worse — the run does nothing, silently, with nobody told the job stopped
  // working. Log it and let the next tick try again.

  async runReminders() {
    try {
      this.logger.log('Running asset maintenance + warranty reminder check…');

      // Recipients beyond the custodian:
      //   FINANCE + ASSOCIATE_FINANCE — sign-off on the asset register
      //   INVENTORY — the day-to-day clerks who actually perform / book
      //     the maintenance. Including them here closes the loop so they
      //     don't depend on someone else forwarding the alert.
      const stewardUsers = await this.prisma.user.findMany({
        where: { role: { in: [UserRole.ASSOCIATE_FINANCE, UserRole.FINANCE, UserRole.INVENTORY] } },
        select: { id: true },
      });

      const now = new Date();
      // IST calendar day, UTC-midnight pinned — see startOfDayIST. Keeps reminder
      // firing aligned to the IST day on any host (Docker runs UTC).
      const startOfToday = startOfDayIST(now);

      await this.runMaintenance(startOfToday, now, stewardUsers);
      await this.runWarranty(startOfToday, stewardUsers);

      this.logger.log('Asset reminder check complete.');
  
    } catch (e) {
      this.logger.error(`Scheduled asset-maintenance reminders failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }

  // -------------------------------------------------------------------
  // Maintenance
  // -------------------------------------------------------------------

  private async runMaintenance(startOfToday: Date, now: Date, stewardUsers: { id: string }[]) {
    // Horizon: anything due in the next 30 days, or already overdue.
    const horizon = new Date(startOfToday);
    horizon.setDate(horizon.getDate() + 30);

    const assets = await this.prisma.fixedAsset.findMany({
      where: {
        nextMaintenanceDueAt: { lte: horizon, not: null },
        ...NOT_DISPOSED,
      },
      select: {
        id: true, assetTag: true, name: true,
        nextMaintenanceDueAt: true, custodianId: true,
        notifiedMaintenance14DaysBefore: true,
        notifiedMaintenance7DaysBefore: true,
        lastMaintenanceDayNotifiedAt: true,
      },
    });

    if (assets.length === 0) {
      this.logger.log('No assets in the maintenance reminder window.');
      return;
    }

    let fired14 = 0, fired7 = 0, firedDayOf = 0;

    for (const a of assets) {
      if (!a.nextMaintenanceDueAt) continue;
      const dueMidnight = startOfDayIST(a.nextMaintenanceDueAt);
      const daysUntil = Math.round((dueMidnight.getTime() - startOfToday.getTime()) / 86_400_000);

      const recipients = await this.buildRecipientSet(a.custodianId, stewardUsers);

      // 14-day mark
      if (!a.notifiedMaintenance14DaysBefore && daysUntil <= 14 && daysUntil > 7) {
        await this.fanOut(
          recipients,
          a.id,
          NotificationType.INFO,
          `Maintenance due in ${daysUntil} days — ${a.assetTag}`,
          `${a.name} (${a.assetTag}) is due for maintenance on ${dueMidnight.toDateString()} — ~2 weeks away.`,
        );
        await this.prisma.fixedAsset.update({
          where: { id: a.id },
          data: { notifiedMaintenance14DaysBefore: true },
        });
        fired14 += 1;
        continue;
      }

      // 7-day mark (also back-fills 14 so the cron doesn't re-fire it)
      if (!a.notifiedMaintenance7DaysBefore && daysUntil <= 7 && daysUntil > 0) {
        await this.fanOut(
          recipients,
          a.id,
          NotificationType.WARNING,
          `Maintenance due in ${daysUntil} day${daysUntil === 1 ? '' : 's'} — ${a.assetTag}`,
          `${a.name} (${a.assetTag}) is due for maintenance on ${dueMidnight.toDateString()} — 1 week left.`,
        );
        await this.prisma.fixedAsset.update({
          where: { id: a.id },
          data: { notifiedMaintenance7DaysBefore: true, notifiedMaintenance14DaysBefore: true },
        });
        fired7 += 1;
        continue;
      }

      // Day-of or overdue — fires every run until the custodian logs maintenance.
      if (daysUntil <= 0) {
        const overdueBy = Math.abs(daysUntil);
        await this.fanOut(
          recipients,
          a.id,
          NotificationType.OVERDUE,
          overdueBy === 0
            ? `Maintenance due today — ${a.assetTag}`
            : `Maintenance overdue by ${overdueBy} day${overdueBy === 1 ? '' : 's'} — ${a.assetTag}`,
          `${a.name} (${a.assetTag}) ${overdueBy === 0 ? 'is due today' : `was due ${overdueBy} day${overdueBy === 1 ? '' : 's'} ago`} — log maintenance to clear this reminder.`,
        );
        await this.prisma.fixedAsset.update({
          where: { id: a.id },
          data: {
            lastMaintenanceDayNotifiedAt: now,
            notifiedMaintenance14DaysBefore: true,
            notifiedMaintenance7DaysBefore: true,
          },
        });
        firedDayOf += 1;
      }
    }

    this.logger.log(`Maintenance reminders — 14d: ${fired14}, 7d: ${fired7}, day-of/overdue: ${firedDayOf}.`);
  }

  // -------------------------------------------------------------------
  // Warranty
  // -------------------------------------------------------------------

  private async runWarranty(startOfToday: Date, stewardUsers: { id: string }[]) {
    const horizon = new Date(startOfToday);
    horizon.setDate(horizon.getDate() + 60);

    const assets = await this.prisma.fixedAsset.findMany({
      where: {
        warrantyExpiresAt: { lte: horizon, not: null },
        ...NOT_DISPOSED,
      },
      select: {
        id: true, assetTag: true, name: true,
        warrantyExpiresAt: true, custodianId: true,
        notifiedWarranty30DaysBefore: true,
        notifiedWarranty7DaysBefore: true,
      },
    });

    if (assets.length === 0) {
      this.logger.log('No assets in the warranty reminder window.');
      return;
    }

    let fired30 = 0, fired7 = 0;

    for (const a of assets) {
      if (!a.warrantyExpiresAt) continue;
      const expMidnight = startOfDayIST(a.warrantyExpiresAt);
      const daysUntil = Math.round((expMidnight.getTime() - startOfToday.getTime()) / 86_400_000);

      const recipients = await this.buildRecipientSet(a.custodianId, stewardUsers);

      // 30-day mark
      if (!a.notifiedWarranty30DaysBefore && daysUntil <= 30 && daysUntil > 7) {
        await this.fanOut(
          recipients,
          a.id,
          NotificationType.INFO,
          `Warranty expires in ${daysUntil} days — ${a.assetTag}`,
          `${a.name} (${a.assetTag}) warranty expires ${expMidnight.toDateString()} — about a month out.`,
        );
        await this.prisma.fixedAsset.update({
          where: { id: a.id },
          data: { notifiedWarranty30DaysBefore: true },
        });
        fired30 += 1;
        continue;
      }
      // 7-day mark (back-fills 30 so it doesn't double-fire)
      if (!a.notifiedWarranty7DaysBefore && daysUntil <= 7) {
        await this.fanOut(
          recipients,
          a.id,
          NotificationType.WARNING,
          daysUntil <= 0
            ? `Warranty expired — ${a.assetTag}`
            : `Warranty expires in ${daysUntil} day${daysUntil === 1 ? '' : 's'} — ${a.assetTag}`,
          `${a.name} (${a.assetTag}) — ${daysUntil <= 0 ? `warranty expired on ${expMidnight.toDateString()}` : `expires on ${expMidnight.toDateString()}`}.`,
        );
        await this.prisma.fixedAsset.update({
          where: { id: a.id },
          data: { notifiedWarranty7DaysBefore: true, notifiedWarranty30DaysBefore: true },
        });
        fired7 += 1;
      }
    }

    this.logger.log(`Warranty reminders — 30d: ${fired30}, 7d/expired: ${fired7}.`);
  }

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------

  private async buildRecipientSet(custodianId: string | null, stewardUsers: { id: string }[]) {
    const set = new Map<string, { id: string }>();
    for (const f of stewardUsers) set.set(f.id, f);
    if (custodianId) set.set(custodianId, { id: custodianId });
    return Array.from(set.values());
  }

  private async fanOut(
    recipients: { id: string }[],
    assetId: string,
    type: NotificationType,
    title: string,
    message: string,
  ) {
    await this.notifications.createManyNotifications(
      recipients.map((r) => ({
        userId: r.id,
        type,
        title,
        message,
        relatedEntityId: assetId,
        relatedEntityType: 'FIXED_ASSET',
      })),
    );
  }
}

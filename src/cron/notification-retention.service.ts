import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import {
  NOTIFICATION_PURGE_BATCH,
  NOTIFICATION_PURGE_MAX_BATCHES,
  NOTIFICATION_RETENTION_DAYS,
  notificationPurgeCutoff,
} from './notification-retention.util';

/**
 * Nightly cleanup of old READ notifications.
 *
 * Nothing ever deleted a notification, and every cron above this one adds a
 * row per recipient per run, so the table only grew. Old read rows are never
 * shown again (the bell lists the newest page), but they still cost index
 * space and backup size forever.
 *
 * Unread notifications are never deleted, however old: an unread row is
 * something a user has not seen yet, and silently removing it would hide it.
 */
@Injectable()
export class NotificationRetentionService {
  private readonly logger = new Logger(NotificationRetentionService.name);

  constructor(private prisma: PrismaClient) {}

  // 3 AM: after the midnight overdue sweep, before the 6 AM FX refresh and the
  // 8 AM reminder crons, when nobody is using the app.
  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'notification-retention' })
  async purgeOldReadNotifications() {
    // Wrapped like the other scheduled entry points: an unhandled rejection
    // surfaces as an obscure scheduler error and the job just stops working,
    // with nobody told. Log it and let tomorrow's run try again.
    try {
      const cutoff = notificationPurgeCutoff(new Date());
      let total = 0;
      let batches = 0;

      // Deleted in fixed-size batches, each its own statement, rather than one
      // DELETE over the whole backlog: a single huge delete holds its row locks
      // and bloats the WAL for as long as it runs, which on the first run could
      // be a long time. Prisma's deleteMany has no LIMIT, hence the raw SQL.
      while (batches < NOTIFICATION_PURGE_MAX_BATCHES) {
        const deleted = await this.prisma.$executeRaw`
          DELETE FROM "Notification"
          WHERE id IN (
            SELECT id FROM "Notification"
            WHERE "isRead" = true AND "createdAt" < ${cutoff}
            LIMIT ${NOTIFICATION_PURGE_BATCH}
          )`;
        total += deleted;
        batches++;
        if (deleted < NOTIFICATION_PURGE_BATCH) break;
      }

      if (total > 0) {
        this.logger.log(
          `Deleted ${total} read notifications older than ${NOTIFICATION_RETENTION_DAYS} days` +
          (batches >= NOTIFICATION_PURGE_MAX_BATCHES ? ' (batch ceiling reached; the rest go tomorrow)' : '') + '.',
        );
      }
    } catch (e) {
      this.logger.error(`Notification retention sweep failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }
}

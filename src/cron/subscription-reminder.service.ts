import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient, NotificationType, UserRole, SubscriptionStatus } from '@prisma/client';
import { NotificationsService } from '../notifications';
import { startOfDayIST } from '../common/utils/ist-day.util';
import { fmtMoney } from '../common/utils/money.util';

/**
 * Subscription expiry reminders. Runs every 4 hours.
 *
 * Cadence (per user spec):
 *   14 days before expiry   → ONE notification per finance user (dedup via notified14DaysBefore)
 *   7 days before expiry    → ONE notification per finance user (dedup via notified7DaysBefore)
 *   On/after expiry day     → ONE notification per IST day (dedup via lastDayOfExpiryNotifiedAt)
 *                             until status flips to PAID. It used to fire every
 *                             run — six identical alerts a day per finance user.
 *
 * Only UNPAID rows are eligible — once finance marks paid the cron skips them
 * until the next cycle (Mark-Paid resets the flags + rolls expiryDate forward).
 *
 * Recipients: every active FINANCE user. SUPER_ADMIN is intentionally NOT
 * notified — too noisy at the CEO level. They can see the subscriptions
 * page directly.
 */
@Injectable()
export class SubscriptionReminderService {
  private readonly logger = new Logger(SubscriptionReminderService.name);

  constructor(
    private prisma: PrismaClient,
    private notificationsService: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_4_HOURS)  // Scheduled entry points are wrapped so a single bad row can't take the job
  // down. An unhandled rejection here surfaces as an obscure scheduler error and
  // — worse — the run does nothing, silently, with nobody told the job stopped
  // working. Log it and let the next tick try again.

  async runReminders() {
    try {
      this.logger.log('Running subscription reminder check...');

      // Soft-delete middleware auto-filters deletedAt rows, so a plain
      // role filter returns only currently-active finance users.
      const financeUsers = await this.prisma.user.findMany({
        where: { role: UserRole.FINANCE, isActive: true, deletedAt: null },
        select: { id: true },
      });

      if (financeUsers.length === 0) {
        this.logger.log('No finance users — skipping subscription reminders.');
        return;
      }

      const now = new Date();
      // Day boundaries for window comparisons. We work in midnight-aligned days
      // so reminders trigger at the *first run on the target day* and dedup
      // correctly even if cron timing drifts within the day. Pinned to the IST
      // calendar date (expiryDate is stored at UTC midnight) so firing is correct
      // on any host TZ — Docker runs UTC. See startOfDayIST.
      const startOfToday = startOfDayIST(now);

      // Pull every UNPAID subscription with expiry in the next 30 days, or
      // already past expiry. Anything further out doesn't need attention.
      const horizon = new Date(startOfToday);
      horizon.setDate(horizon.getDate() + 30);

      const subs = await this.prisma.subscription.findMany({
        where: {
          status: SubscriptionStatus.UNPAID,
          expiryDate: { lte: horizon },
        },
      });

      if (subs.length === 0) {
        this.logger.log('No subscriptions in reminder window.');
        return;
      }

      this.logger.log(`Checking ${subs.length} UNPAID subscriptions for reminders.`);

      let fired14 = 0;
      let fired7 = 0;
      let firedDayOf = 0;

      for (const sub of subs) {
        const expiryMidnight = startOfDayIST(sub.expiryDate);
        const daysUntilExpiry = Math.round(
          (expiryMidnight.getTime() - startOfToday.getTime()) / 86_400_000,
        );

        // ---- 14-day reminder (fire once) ------------------------------
        if (!sub.notified14DaysBefore && daysUntilExpiry <= 14 && daysUntilExpiry > 7) {
          await this.fanOut(
            financeUsers,
            sub.id,
            NotificationType.INFO,
            `Subscription expiring in ${daysUntilExpiry} days — ${sub.name}`,
            this.buildMessage(sub, daysUntilExpiry, '14d'),
          );
          await this.prisma.subscription.update({
            where: { id: sub.id },
            data: { notified14DaysBefore: true },
          });
          fired14 += 1;
          continue;
        }

        // ---- 7-day reminder (fire once) -------------------------------
        if (!sub.notified7DaysBefore && daysUntilExpiry <= 7 && daysUntilExpiry > 0) {
          await this.fanOut(
            financeUsers,
            sub.id,
            NotificationType.WARNING,
            `Subscription expiring in ${daysUntilExpiry} day${daysUntilExpiry === 1 ? '' : 's'} — ${sub.name}`,
            this.buildMessage(sub, daysUntilExpiry, '7d'),
          );
          await this.prisma.subscription.update({
            where: { id: sub.id },
            data: {
              notified7DaysBefore: true,
              // If it skipped the 14-day window (e.g. created late), mark
              // it too so we don't fire that one retroactively.
              notified14DaysBefore: true,
            },
          });
          fired7 += 1;
          continue;
        }

        // ---- Day-of / overdue (once per day until PAID) ---------------
        // The cron runs every 4 hours; the stamp written below is what keeps
        // the later runs of the same IST day quiet.
        const alreadyToday =
          sub.lastDayOfExpiryNotifiedAt != null && sub.lastDayOfExpiryNotifiedAt >= startOfToday;
        if (daysUntilExpiry <= 0 && !alreadyToday) {
          await this.fanOut(
            financeUsers,
            sub.id,
            NotificationType.OVERDUE,
            daysUntilExpiry === 0
              ? `Subscription expires today — ${sub.name}`
              : `Subscription overdue by ${Math.abs(daysUntilExpiry)} day${Math.abs(daysUntilExpiry) === 1 ? '' : 's'} — ${sub.name}`,
            this.buildMessage(sub, daysUntilExpiry, 'day-of'),
          );
          await this.prisma.subscription.update({
            where: { id: sub.id },
            data: {
              lastDayOfExpiryNotifiedAt: now,
              // Mark the earlier flags so they don't re-fire if this row
              // somehow lapsed past them without being notified (e.g. a
              // freshly imported row already past expiry).
              notified14DaysBefore: true,
              notified7DaysBefore: true,
            },
          });
          firedDayOf += 1;
        }
      }

      this.logger.log(
        `Subscription reminders fired — 14d: ${fired14}, 7d: ${fired7}, day-of/overdue: ${firedDayOf}.`,
      );
  
    } catch (e) {
      this.logger.error(`Scheduled subscription reminders failed: ${(e as Error)?.message || e}`, (e as Error)?.stack);
    }
  }

  private async fanOut(
    users: { id: string }[],
    subId: string,
    type: NotificationType,
    title: string,
    message: string,
  ) {
    await this.notificationsService.createManyNotifications(
      users.map((u) => ({
        userId: u.id,
        type,
        title,
        message,
        relatedEntityId: subId,
        relatedEntityType: 'SUBSCRIPTION',
      })),
    );
  }

  private buildMessage(
    sub: { name: string; vendor: string | null; amount: any; currency: string; expiryDate: Date },
    daysUntilExpiry: number,
    bucket: '14d' | '7d' | 'day-of',
  ): string {
    const cost = sub.amount ? ` (${fmtMoney(sub.amount, sub.currency)})` : '';
    const vendor = sub.vendor ? ` from ${sub.vendor}` : '';
    const expiryStr = sub.expiryDate.toDateString();

    if (bucket === '14d') {
      return `${sub.name}${vendor}${cost} expires on ${expiryStr} — about 2 weeks out. Renew or cancel before then.`;
    }
    if (bucket === '7d') {
      return `${sub.name}${vendor}${cost} expires on ${expiryStr} — 1 week left. Make sure renewal is processed.`;
    }
    // day-of / overdue
    if (daysUntilExpiry === 0) {
      return `${sub.name}${vendor}${cost} expires today (${expiryStr}). Mark it paid once renewal is processed.`;
    }
    return `${sub.name}${vendor}${cost} expired on ${expiryStr} (${Math.abs(daysUntilExpiry)} day${Math.abs(daysUntilExpiry) === 1 ? '' : 's'} ago). Mark it paid as soon as the renewal goes through to stop these reminders.`;
  }
}

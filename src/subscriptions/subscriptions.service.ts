import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaClient, SubscriptionStatus } from '@prisma/client';
import { CreateSubscriptionDto, UpdateSubscriptionDto, MarkPaidDto } from './dto';
import { startOfDayIST } from '../common/utils/ist-day.util';

/**
 * Subscriptions tracker — keeps the org's recurring SaaS bills (Claude,
 * Zoho, Tally…) on a single page so Finance has one source of truth for
 * what's due and when. Each row carries its own renewal cadence; on
 * Mark-Paid we auto-roll `expiryDate` forward by `renewalIntervalDays`
 * (or to a caller-supplied override if finance is paying a multi-year
 * cycle / shifting dates), reset the per-cycle reminder flags, and
 * stamp who paid + what reference.
 *
 * Reminders themselves live in the cron service — see
 * `subscription-reminder.service.ts` — and consume the flags this
 * service maintains.
 *
 * Access control is enforced at the controller layer (FINANCE +
 * SUPER_ADMIN only). ASSOCIATE_FINANCE deliberately CANNOT see
 * subscriptions — finance head's books, not the assistant's.
 */
@Injectable()
export class SubscriptionsService {
  constructor(private prisma: PrismaClient) {}

  /**
   * List all non-deleted subscriptions. Sorted by expiry asc with UNPAID
   * first so the most urgent rows float to the top of the page.
   * Soft-delete middleware already filters deletedAt rows out, but we
   * keep the order explicit so the UI doesn't have to re-sort.
   */
  async findAll(opts: { status?: SubscriptionStatus; take?: number; skip?: number; search?: string } = {}) {
    const where: any = {};
    if (opts.status) where.status = opts.status;
    const s = opts.search?.trim();
    if (s) {
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { vendor: { contains: s, mode: 'insensitive' } },
        { description: { contains: s, mode: 'insensitive' } },
      ];
    }
    // Default take is high (500) so non-paginating callers (the finance
    // dashboard "expiring soon" tile reads all UNPAID rows) still get the
    // full set. The subscriptions table passes take=10.
    const take = Math.min(opts.take ?? 500, 1000);
    const skip = opts.skip ?? 0;
    const [items, total] = await this.prisma.$transaction([
      this.prisma.subscription.findMany({
        where,
        // `select` (not `include`): the subscriptions table reads the scalars
        // below + lastPaidBy.name; the finance dashboard tile reads only
        // expiryDate. The `createdBy` relation, both user `email`s, the FK
        // scalars, the three per-cycle cron flags, and createdAt/updatedAt/
        // deletedAt are all unread here — dropped.
        select: {
          id: true,
          name: true,
          vendor: true,
          description: true,
          amount: true,
          currency: true,
          expiryDate: true,
          renewalIntervalDays: true,
          status: true,
          lastPaidAt: true,
          lastPaidReference: true,
          notes: true,
          url: true,
          lastPaidBy: { select: { id: true, name: true } },
        },
        orderBy: [{ status: 'asc' }, { expiryDate: 'asc' }],
        take,
        skip,
      }),
      this.prisma.subscription.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Lightweight expiry summary over UNPAID rows — the integers two surfaces
   * render, replacing each pulling every UNPAID row to `.filter()` client-side.
   * Day bucketing matches the dashboards + reminder cron (local-midnight
   * calendar day); counts run through the soft-delete middleware, so deleted
   * rows are excluded just like findAll. Returns four integers:
   *   - `overdue`  : expiry day strictly before today (raw ts < startToday)
   *   - `due14`    : expiry day in [today, today+14] (ts in [startToday, +15d))
   *   - `dueToday` : expiry day == today (ts in [startToday, +1d)); a SUBSET
   *                  of `due14`, exposed so the Subscriptions page can split
   *                  "expires today" into its overdue chip without a new query
   *   - `unpaid`   : total UNPAID count (the page's "Unpaid" chip)
   * Finance dashboard reads {due14, overdue}; the Subscriptions page derives
   * its today-inclusive chips as overdue+dueToday / due14−dueToday / unpaid.
   */
  async expirySummary() {
    // IST day boundaries (date-only `expiryDate` is stored at UTC midnight;
    // pinning to the IST calendar date keeps these counts correct on any host
    // TZ — see startOfDayIST). Mirrors the dashboard tile + reminder-cron math.
    const startToday = startOfDayIST();
    const startTomorrow = new Date(startToday.getTime() + 1 * 86_400_000);
    const due14End = new Date(startToday.getTime() + 15 * 86_400_000);
    const [overdue, due14, dueToday, unpaid] = await this.prisma.$transaction([
      this.prisma.subscription.count({
        where: { status: SubscriptionStatus.UNPAID, expiryDate: { lt: startToday } },
      }),
      this.prisma.subscription.count({
        where: { status: SubscriptionStatus.UNPAID, expiryDate: { gte: startToday, lt: due14End } },
      }),
      this.prisma.subscription.count({
        where: { status: SubscriptionStatus.UNPAID, expiryDate: { gte: startToday, lt: startTomorrow } },
      }),
      this.prisma.subscription.count({
        where: { status: SubscriptionStatus.UNPAID },
      }),
    ]);
    return { due14, overdue, dueToday, unpaid };
  }

  async findOne(id: string) {
    const row = await this.prisma.subscription.findUnique({
      where: { id },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        lastPaidBy: { select: { id: true, name: true, email: true } },
      },
    });
    if (!row) throw new NotFoundException('Subscription not found.');
    return row;
  }

  async create(currentUser: { id: string }, dto: CreateSubscriptionDto) {
    const name = dto.name?.trim();
    if (!name) throw new BadRequestException('Name is required.');

    const expiry = new Date(dto.expiryDate);
    if (Number.isNaN(expiry.getTime())) {
      throw new BadRequestException('expiryDate must be a valid ISO date.');
    }
    // A NEW subscription cannot already have expired. The whole point of the
    // record is the renewal reminder, and one dated in the past fires "overdue"
    // the moment it is saved — so a mistyped year silently creates a permanent
    // red row nobody can explain. Editing an existing subscription is left
    // alone: an expiry date legitimately moves into the past as time passes.
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    if (expiry < startOfToday) {
      throw new BadRequestException(
        `The expiry date ${expiry.toISOString().slice(0, 10)} is already in the past. A new subscription needs a renewal date in the future.`,
      );
    }

    return this.prisma.subscription.create({
      data: {
        name,
        vendor: dto.vendor?.trim() || null,
        description: dto.description?.trim() || null,
        expiryDate: expiry,
        amount: dto.amount ?? null,
        currency: (dto.currency?.trim() || 'INR').toUpperCase(),
        renewalIntervalDays: dto.renewalIntervalDays ?? null,
        status: dto.status ?? SubscriptionStatus.UNPAID,
        notes: dto.notes?.trim() || null,
        url: dto.url?.trim() || null,
        createdById: currentUser.id,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        lastPaidBy: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Partial update. Editing the expiry by hand resets the per-cycle
   * reminder flags so a freshly-moved date triggers reminders from
   * scratch (otherwise a date pushed forward could leave
   * `notified7DaysBefore=true` stale, and we'd skip the new 7-day mark).
   */
  async update(id: string, dto: UpdateSubscriptionDto) {
    await this.findOne(id);

    const data: any = {
      name: dto.name?.trim(),
      vendor: dto.vendor !== undefined ? (dto.vendor?.trim() || null) : undefined,
      description:
        dto.description !== undefined ? (dto.description?.trim() || null) : undefined,
      amount: dto.amount,
      currency: dto.currency !== undefined ? (dto.currency?.trim() || 'INR').toUpperCase() : undefined,
      renewalIntervalDays: dto.renewalIntervalDays,
      status: dto.status,
      notes: dto.notes !== undefined ? (dto.notes?.trim() || null) : undefined,
      url: dto.url !== undefined ? (dto.url?.trim() || null) : undefined,
    };

    if (dto.expiryDate !== undefined) {
      const expiry = new Date(dto.expiryDate);
      if (Number.isNaN(expiry.getTime())) {
        throw new BadRequestException('expiryDate must be a valid ISO date.');
      }
      data.expiryDate = expiry;
      // Fresh cycle — re-arm the reminder flags so the new expiry
      // triggers fresh 14d/7d/day-of notifications.
      data.notified14DaysBefore = false;
      data.notified7DaysBefore = false;
      data.lastDayOfExpiryNotifiedAt = null;
    }

    return this.prisma.subscription.update({
      where: { id },
      data,
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        lastPaidBy: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Mark a subscription paid for the current cycle. This:
   *  - Flips status → PAID
   *  - Stamps lastPaidAt / lastPaidBy / lastPaidReference
   *  - Resets all per-cycle reminder flags
   *  - Rolls expiryDate forward by renewalIntervalDays (default behaviour),
   *    OR to the explicit `newExpiryDate` if finance is overriding (e.g.
   *    paid a 2-year cycle at once, or vendor shifted the renewal date).
   *  - Flips status back to UNPAID once the date is rolled (so next
   *    cycle's reminders pick it back up). If finance leaves
   *    renewalIntervalDays null AND doesn't pass newExpiryDate, the row
   *    stays PAID — non-recurring one-shot subscription, no next cycle.
   */
  async markPaid(currentUser: { id: string }, id: string, dto: MarkPaidDto) {
    const sub = await this.findOne(id);

    let nextExpiry: Date | null = null;
    if (dto.newExpiryDate) {
      const candidate = new Date(dto.newExpiryDate);
      if (Number.isNaN(candidate.getTime())) {
        throw new BadRequestException('newExpiryDate must be a valid ISO date.');
      }
      nextExpiry = candidate;
    } else if (sub.renewalIntervalDays && sub.renewalIntervalDays > 0) {
      // Auto-roll from the CURRENT expiryDate (not from now) so multiple
      // cycles paid late don't compound drift: paying a cycle that's 5 days
      // overdue still lands exactly `renewalIntervalDays` from the original
      // due date, keeping the subscription on its original cycle grid.
      //
      // But advance in WHOLE intervals until the result is actually in the
      // future. A single roll left a subscription overdue by more than one
      // full interval with a next expiry still in the past, so it came straight
      // back as overdue and one Mark Paid could never clear it — an annual
      // subscription 13 months late needed two payments recorded to look
      // current. Stepping by whole intervals keeps the grid alignment (the new
      // date is still an exact multiple of the interval from the original) while
      // guaranteeing one Mark Paid clears the row.
      const base = new Date(sub.expiryDate);
      base.setDate(base.getDate() + sub.renewalIntervalDays);
      // Bounded: renewalIntervalDays is > 0 in this branch, so this terminates.
      // The cap is a backstop against absurd data (a 1-day interval on a date
      // decades in the past) rather than an expected path.
      const now = new Date();
      let rolls = 0;
      while (base <= now && rolls < 1000) {
        base.setDate(base.getDate() + sub.renewalIntervalDays);
        rolls++;
      }
      nextExpiry = base;
    }

    const nextStatus = nextExpiry ? SubscriptionStatus.UNPAID : SubscriptionStatus.PAID;

    // Conditional on the expiry date still being the one this payment was
    // computed from. Two Mark Paid clicks (a double-click, or two people)
    // both read the same expiry, and the second unconditional write rolled
    // the date on from the first's — skipping a whole renewal cycle that
    // nobody paid for. The loser now gets a 409 instead.
    const claimed = await this.prisma.subscription.updateMany({
      where: { id, expiryDate: sub.expiryDate },
      data: {
        status: nextStatus,
        lastPaidAt: new Date(),
        lastPaidById: currentUser.id,
        lastPaidReference: dto.reference?.trim() || null,
        // Fresh cycle (or no next cycle at all) — re-arm reminders.
        notified14DaysBefore: false,
        notified7DaysBefore: false,
        lastDayOfExpiryNotifiedAt: null,
        ...(nextExpiry ? { expiryDate: nextExpiry } : {}),
      },
    });
    if (claimed.count === 0) {
      throw new ConflictException('This subscription was already marked paid — refresh to see the new expiry.');
    }
    return this.prisma.subscription.findUniqueOrThrow({
      where: { id },
      include: {
        createdBy: { select: { id: true, name: true, email: true } },
        lastPaidBy: { select: { id: true, name: true, email: true } },
      },
    });
  }

  /**
   * Soft delete. The middleware in `prisma/soft-delete-middleware.ts`
   * intercepts `delete` for Subscription (declared in SOFT_DELETE_MODELS)
   * and rewrites it to `update { deletedAt: new Date() }`, so subsequent
   * reads are filtered automatically.
   */
  async remove(id: string) {
    await this.findOne(id);
    await this.prisma.subscription.delete({ where: { id } });
    return { ok: true };
  }
}

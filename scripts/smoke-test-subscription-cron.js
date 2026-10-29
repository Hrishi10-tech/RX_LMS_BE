/**
 * Smoke-tests the subscription reminder cron logic by:
 *   1. Inserting test subscriptions at the 14-day / 7-day / day-of / overdue marks
 *   2. Invoking runReminders() directly (bypassing the cron schedule)
 *   3. Asserting flags + notifications fired correctly
 *
 * Cleans up after itself.
 */
require('reflect-metadata');
const { NestFactory } = require('@nestjs/core');
const { PrismaClient } = require('@prisma/client');
const { AppModule } = require('../dist/app.module');
const { SubscriptionReminderService } = require('../dist/cron/subscription-reminder.service');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  ✓', name, extra ? '— ' + extra : ''); }
  else      { fail++; console.log('  ✗', name, extra ? '— ' + extra : ''); }
};

const TAG = '__smoketest__';

function daysFromNow(d) {
  const t = new Date();
  t.setHours(12, 0, 0, 0);   // midday so cron's midnight-aligned math is stable
  t.setDate(t.getDate() + d);
  return t;
}

(async () => {
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  const prisma = app.get(PrismaClient);
  const reminder = app.get(SubscriptionReminderService);

  // Find the finance user (recipient of every reminder).
  const finance = await prisma.user.findFirst({ where: { role: 'FINANCE' } });
  if (!finance) { console.error('No FINANCE user'); process.exit(1); }

  // Wipe any prior smoke-test data.
  await prisma.notification.deleteMany({ where: { relatedEntityType: 'SUBSCRIPTION', userId: finance.id, title: { contains: TAG } } });
  await prisma.subscription.deleteMany({ where: { name: { startsWith: TAG } } });

  console.log('\n=== Seed subscriptions at boundary dates ===');
  const seed = async (label, days) => {
    return prisma.subscription.create({
      data: {
        name: TAG + label,
        expiryDate: daysFromNow(days),
        status: 'UNPAID',
        currency: 'INR',
        createdById: finance.id,
      },
    });
  };
  const s14    = await seed('-14d', 14);
  const s10    = await seed('-10d', 10);
  const s7     = await seed('-7d',   7);
  const s3     = await seed('-3d',   3);
  const sToday = await seed('-today', 0);
  const sOver  = await seed('-overdue', -5);
  const sFar   = await seed('-30d', 30);  // outside reminder window for first run
  ok('seeded 7 boundary subscriptions', true);

  console.log('\n=== Run 1: fresh cron pass ===');
  await reminder.runReminders();

  // Re-read all rows to inspect flag state.
  const after1 = await prisma.subscription.findMany({
    where: { name: { startsWith: TAG } },
    select: { id: true, name: true, notified14DaysBefore: true, notified7DaysBefore: true, lastDayOfExpiryNotifiedAt: true },
  });
  const by = (label) => after1.find(r => r.name === TAG + label);

  ok('s14 (14d) fired 14-day flag',         by('-14d').notified14DaysBefore === true);
  ok('s10 (10d) fired 14-day flag',         by('-10d').notified14DaysBefore === true);
  ok('s10 did NOT fire 7-day flag yet',     by('-10d').notified7DaysBefore === false);
  ok('s7 (7d) fired 7-day flag',            by('-7d').notified7DaysBefore === true);
  ok('s7 also marked 14-day (back-fill)',   by('-7d').notified14DaysBefore === true);
  ok('s3 (3d) fired 7-day flag',            by('-3d').notified7DaysBefore === true);
  ok('sToday stamped lastDayOf...',         !!by('-today').lastDayOfExpiryNotifiedAt);
  ok('sOverdue stamped lastDayOf...',       !!by('-overdue').lastDayOfExpiryNotifiedAt);
  ok('sFar (30d) untouched',                by('-30d').notified14DaysBefore === false
                                              && by('-30d').notified7DaysBefore === false
                                              && by('-30d').lastDayOfExpiryNotifiedAt === null);

  // Notifications were fanned out — one per finance user per sub that fired.
  const notes1 = await prisma.notification.findMany({
    where: { userId: finance.id, relatedEntityType: 'SUBSCRIPTION', title: { contains: TAG } },
  });
  const titleHas = (substr) => notes1.some(n => n.title.includes(substr));
  ok('notifications fanned out',            notes1.length >= 6, notes1.length + ' notifications');
  ok('one 14-day notification (s14)',       titleHas('14 days: ' + TAG + '-14d') || titleHas(TAG + '-14d'));
  ok('one OVERDUE notification (sOver)',    notes1.some(n => n.type === 'OVERDUE' && n.title.includes(TAG + '-overdue')));
  ok('one OVERDUE notification (sToday)',   notes1.some(n => n.type === 'OVERDUE' && n.title.includes(TAG + '-today')));

  console.log('\n=== Run 2: idempotency — flagged rows do NOT re-fire ===');
  const beforeRun2 = notes1.length;
  await reminder.runReminders();
  const notes2 = await prisma.notification.findMany({
    where: { userId: finance.id, relatedEntityType: 'SUBSCRIPTION', title: { contains: TAG } },
  });
  const delta = notes2.length - beforeRun2;
  // Day-of + overdue fire every run; the 4 "future" rows (14d/10d/7d/3d) must NOT re-fire.
  // So delta should be exactly 2 (sToday + sOverdue), not 6.
  ok('14d/7d rows did NOT re-fire',         delta === 2,
                                            delta + ' new notifications (expected exactly 2: today + overdue)');

  console.log('\n=== Run 3: PAID rows are skipped entirely ===');
  await prisma.subscription.update({
    where: { id: sToday.id },
    data: { status: 'PAID', notified14DaysBefore: false, notified7DaysBefore: false, lastDayOfExpiryNotifiedAt: null },
  });
  const beforeRun3 = (await prisma.notification.count({
    where: { userId: finance.id, relatedEntityType: 'SUBSCRIPTION', title: { contains: TAG } },
  }));
  await reminder.runReminders();
  const afterRun3 = (await prisma.notification.count({
    where: { userId: finance.id, relatedEntityType: 'SUBSCRIPTION', title: { contains: TAG } },
  }));
  // Only sOverdue should fire (it's still UNPAID + overdue). sToday is now PAID → skipped.
  ok('PAID row not notified',               afterRun3 - beforeRun3 === 1, (afterRun3 - beforeRun3) + ' new');

  // Cleanup
  console.log('\n=== Cleanup ===');
  await prisma.notification.deleteMany({ where: { relatedEntityType: 'SUBSCRIPTION', userId: finance.id, title: { contains: TAG } } });
  await prisma.subscription.deleteMany({ where: { name: { startsWith: TAG } } });
  console.log('  cleaned up smoke-test data');

  await app.close();

  console.log('\n=== Summary ===');
  console.log('  PASS:', pass);
  console.log('  FAIL:', fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL:', e); process.exit(1); });

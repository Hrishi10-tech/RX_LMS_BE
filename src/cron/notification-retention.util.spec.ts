import {
  NOTIFICATION_PURGE_BATCH,
  NOTIFICATION_RETENTION_DAYS,
  notificationPurgeCutoff,
} from './notification-retention.util';

describe('notificationPurgeCutoff', () => {
  const now = new Date('2026-10-23T03:00:00.000Z');

  it('is exactly 90 days before now by default', () => {
    expect(NOTIFICATION_RETENTION_DAYS).toBe(90);
    expect(notificationPurgeCutoff(now).toISOString()).toBe('2026-07-25T03:00:00.000Z');
  });

  it('keeps a notification from 89 days ago and lets one from 91 days ago go', () => {
    const cutoff = notificationPurgeCutoff(now);
    const day = 24 * 60 * 60 * 1000;
    expect(new Date(now.getTime() - 89 * day) < cutoff).toBe(false);
    expect(new Date(now.getTime() - 91 * day) < cutoff).toBe(true);
  });

  it('honours a custom window', () => {
    expect(notificationPurgeCutoff(now, 1).toISOString()).toBe('2026-10-22T03:00:00.000Z');
  });

  it('refuses a window that would delete today\'s notifications', () => {
    expect(() => notificationPurgeCutoff(now, 0)).toThrow();
    expect(() => notificationPurgeCutoff(now, -5)).toThrow();
    expect(() => notificationPurgeCutoff(now, Number.NaN)).toThrow();
  });

  it('does not mutate the date it is given', () => {
    const input = new Date(now);
    notificationPurgeCutoff(input);
    expect(input.getTime()).toBe(now.getTime());
  });

  it('keeps each DELETE small', () => {
    expect(NOTIFICATION_PURGE_BATCH).toBeLessThanOrEqual(10000);
  });
});

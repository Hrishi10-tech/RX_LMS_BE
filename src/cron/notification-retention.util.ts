/**
 * Retention rules for the Notification table, kept pure so the arithmetic can
 * be pinned in a spec (the cron service itself imports @nestjs/common, which
 * Jest cannot load — see jest.config.js).
 */

/** Read notifications older than this are deleted by the nightly sweep. */
export const NOTIFICATION_RETENTION_DAYS = 90;

/**
 * Rows removed per DELETE statement. Each batch is its own short statement, so
 * the table is never locked for longer than one batch takes, and a user
 * marking things read during the sweep only ever waits on that.
 */
export const NOTIFICATION_PURGE_BATCH = 5000;

/**
 * A ceiling on batches per run, so a first run against a years-old backlog, or
 * a bug that keeps reporting full batches, cannot spin forever. 200 x 5,000 is
 * a million rows a night; anything left over goes on the next night.
 */
export const NOTIFICATION_PURGE_MAX_BATCHES = 200;

/**
 * The instant before which a READ notification may be deleted. Plain
 * milliseconds rather than calendar days: a few hours either side of the 90-day
 * mark does not matter here, and this way the result does not depend on the
 * host's time zone or a daylight-saving change.
 */
export function notificationPurgeCutoff(now: Date, retentionDays = NOTIFICATION_RETENTION_DAYS): Date {
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    // A zero or negative window would delete everything read today. Refuse
    // rather than guess — the caller passes a constant, so this only fires on
    // a code change gone wrong.
    throw new Error(`Notification retention must be at least 1 day, got ${retentionDays}`);
  }
  return new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
}

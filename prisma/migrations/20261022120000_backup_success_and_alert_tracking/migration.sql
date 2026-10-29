-- Separate "last time a backup SUCCEEDED" from "last time one was attempted",
-- and remember when the operator was last alerted.
--
-- WHY. `lastBackupAt` was written on success AND on failure, and /api/health
-- computed `hoursSinceLastBackup` from it. So a backup failing every hour
-- reported 0 hours since the last backup, forever — the one freshness number
-- in the system read healthiest exactly while nothing was being saved.
--
-- `lastBackupAt` keeps its meaning of "last attempt" so nothing that reads it
-- changes behaviour; the new column is the one that answers "how old is the
-- newest copy that actually exists off-site".
--
-- Additive and nullable: safe to apply on a running production database, no
-- lock beyond the brief ALTER, no default to rewrite.
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "lastBackupSucceededAt" TIMESTAMP(3);

-- When the last failure / staleness alert went out, so an outage lasting days
-- produces one alert and then a daily reminder, not one alert every hour.
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "lastAlertAt" TIMESTAMP(3);

-- Backfill: a row whose last attempt succeeded already knows its last success.
-- A row whose last attempt FAILED does not — the previous success time was
-- overwritten by the bug above and cannot be recovered — so it stays NULL and
-- the watchdog treats it as stale. That errs toward alerting, which is the
-- right direction for a backup.
UPDATE "BackupConfig"
   SET "lastBackupSucceededAt" = "lastBackupAt"
 WHERE "lastBackupResult" = 'OK'
   AND "lastBackupSucceededAt" IS NULL;

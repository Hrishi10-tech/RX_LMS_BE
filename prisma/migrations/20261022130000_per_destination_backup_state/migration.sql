-- Let S3 and GitHub run side by side, each on its own schedule.
--
-- Until now BackupConfig held ONE active destination: switching to GitHub
-- turned S3 off, and the status columns described whichever was active. Two
-- independent providers is the point of having two — an expired GitHub token
-- or a lapsed S3 bill should leave the other still taking copies — so each
-- destination now carries its own switch, its own last attempt / last success
-- / result, and its own alert throttle.
--
-- Cadence is fixed in code, not stored: S3 every hour, GitHub once a day.
-- GitHub is daily because git keeps every version it has ever held, so an
-- hourly upload would grow the repository without bound even after retention
-- deletes the files from the tree.
--
-- Columns are prefixed github* / s3*, the same convention the credentials on
-- this row already use. Additive, defaulted or nullable — safe on a live DB.
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "s3Enabled"             BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "s3LastAttemptAt"       TIMESTAMP(3);
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "s3LastSucceededAt"     TIMESTAMP(3);
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "s3LastResult"          TEXT;
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "s3LastAlertAt"         TIMESTAMP(3);
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "githubEnabled"         BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "githubLastAttemptAt"   TIMESTAMP(3);
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "githubLastSucceededAt" TIMESTAMP(3);
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "githubLastResult"      TEXT;
ALTER TABLE "BackupConfig" ADD COLUMN IF NOT EXISTS "githubLastAlertAt"     TIMESTAMP(3);

-- Carry the existing single-destination setup across, so nothing that is
-- backing up today stops on deploy. The active destination becomes switched
-- on; its status columns are copied into its own prefix. The other
-- destination stays off until someone turns it on — saved credentials alone
-- are not consent to start uploading somewhere new.
UPDATE "BackupConfig" SET
  "s3Enabled"         = ("destination" = 'S3' AND "enabled"),
  "s3LastAttemptAt"   = CASE WHEN "destination" = 'S3' THEN "lastBackupAt" END,
  "s3LastSucceededAt" = CASE WHEN "destination" = 'S3' THEN "lastBackupSucceededAt" END,
  "s3LastResult"      = CASE WHEN "destination" = 'S3' THEN "lastBackupResult" END,
  "s3LastAlertAt"     = CASE WHEN "destination" = 'S3' THEN "lastAlertAt" END,
  "githubEnabled"         = ("destination" = 'GITHUB' AND "enabled"),
  "githubLastAttemptAt"   = CASE WHEN "destination" = 'GITHUB' THEN "lastBackupAt" END,
  "githubLastSucceededAt" = CASE WHEN "destination" = 'GITHUB' THEN "lastBackupSucceededAt" END,
  "githubLastResult"      = CASE WHEN "destination" = 'GITHUB' THEN "lastBackupResult" END,
  "githubLastAlertAt"     = CASE WHEN "destination" = 'GITHUB' THEN "lastAlertAt" END;

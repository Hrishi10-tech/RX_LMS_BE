-- Swap Google Drive for S3 as the second backup destination.
-- GDrive is gone for good (Google service accounts can't upload to
-- personal Drives — hard policy limit). S3 is the production standard
-- and works with AWS, Cloudflare R2, Backblaze B2, DO Spaces, MinIO.
-- GitHub stays as the free-tier option.

-- Drop GDrive columns. We're pre-launch so no real data is lost; the
-- short-lived dev configs that existed are wiped along with the column.
ALTER TABLE "BackupConfig"
  DROP COLUMN IF EXISTS "encryptedServiceAccount",
  DROP COLUMN IF EXISTS "iv",
  DROP COLUMN IF EXISTS "authTag",
  DROP COLUMN IF EXISTS "folderId",
  DROP COLUMN IF EXISTS "lastBackupDriveFileId";

-- Add S3 columns. All optional — populated when super-admin saves S3 creds.
ALTER TABLE "BackupConfig"
  ADD COLUMN "s3EncryptedAccessKeyId" TEXT,
  ADD COLUMN "s3AccessKeyIdIv"        TEXT,
  ADD COLUMN "s3AccessKeyIdAuthTag"   TEXT,
  ADD COLUMN "s3EncryptedSecretKey"   TEXT,
  ADD COLUMN "s3SecretKeyIv"          TEXT,
  ADD COLUMN "s3SecretKeyAuthTag"     TEXT,
  ADD COLUMN "s3Bucket"               TEXT,
  ADD COLUMN "s3Region"               TEXT,
  ADD COLUMN "s3Prefix"               TEXT,
  ADD COLUMN "s3Endpoint"             TEXT,
  ADD COLUMN "lastBackupRef"          TEXT;

-- Rotate the BackupDestination enum: drop GDRIVE, add S3.
-- Postgres can't ADD/REMOVE enum values inside the same transaction
-- without recreating the type. Easier path: create a new enum, swap,
-- drop the old one.
CREATE TYPE "BackupDestination_new" AS ENUM ('NONE', 'GITHUB', 'S3');

-- Any row currently set to GDRIVE gets reset to NONE — the GDrive creds
-- are already wiped by the column drops above, so leaving destination
-- = GDRIVE would point at a half-cleared config the cron can't satisfy.
ALTER TABLE "BackupConfig"
  ALTER COLUMN "destination" DROP DEFAULT,
  ALTER COLUMN "destination" TYPE "BackupDestination_new" USING (
    CASE "destination"::text
      WHEN 'GITHUB' THEN 'GITHUB'::"BackupDestination_new"
      ELSE 'NONE'::"BackupDestination_new"
    END
  ),
  ALTER COLUMN "destination" SET DEFAULT 'NONE'::"BackupDestination_new";

DROP TYPE "BackupDestination";
ALTER TYPE "BackupDestination_new" RENAME TO "BackupDestination";

-- If a destination was zeroed out by the enum swap above, also flip
-- enabled off so the cron doesn't fire against a destination of NONE.
UPDATE "BackupConfig" SET "enabled" = false WHERE "destination" = 'NONE';

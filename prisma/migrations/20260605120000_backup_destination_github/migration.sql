-- CreateEnum
CREATE TYPE "BackupDestination" AS ENUM ('NONE', 'GDRIVE', 'GITHUB');

-- AlterTable
ALTER TABLE "BackupConfig"
  ADD COLUMN "githubEncryptedToken" TEXT,
  ADD COLUMN "githubTokenIv"        TEXT,
  ADD COLUMN "githubTokenAuthTag"   TEXT,
  ADD COLUMN "githubRepo"           TEXT,
  ADD COLUMN "githubBranch"         TEXT,
  ADD COLUMN "destination"          "BackupDestination" NOT NULL DEFAULT 'NONE';

-- If a row already has Drive creds saved, mark it as GDRIVE so existing
-- configs don't silently break.
UPDATE "BackupConfig"
SET "destination" = 'GDRIVE'
WHERE "encryptedServiceAccount" IS NOT NULL AND "folderId" IS NOT NULL;

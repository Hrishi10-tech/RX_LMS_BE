-- Session kill-switch + per-account brute-force lockout.
-- IF NOT EXISTS on sessionsValidFrom: the column already exists in some
-- environments (an earlier orphaned migration created it); idempotent so this
-- is a no-op there and creates it cleanly on a fresh database.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "sessionsValidFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "failedLoginAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "lockedUntil" TIMESTAMP(3);

-- An earlier orphaned migration created User.sessionsValidFrom as NULLABLE in
-- some environments, leaving existing rows NULL — which breaks reads now that
-- the column is modelled non-nullable. Backfill and enforce NOT NULL. Fully
-- idempotent: a no-op where the column was already created correctly.

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "sessionsValidFrom" TIMESTAMP(3);
UPDATE "User" SET "sessionsValidFrom" = COALESCE("sessionsValidFrom", "createdAt", CURRENT_TIMESTAMP) WHERE "sessionsValidFrom" IS NULL;
ALTER TABLE "User" ALTER COLUMN "sessionsValidFrom" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "User" ALTER COLUMN "sessionsValidFrom" SET NOT NULL;

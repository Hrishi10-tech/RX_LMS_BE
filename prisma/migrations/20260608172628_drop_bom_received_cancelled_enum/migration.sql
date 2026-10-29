-- Drop dead enum values from BomListStatus.
-- `RECEIVED` and `CANCELLED` were defined in the schema but no code path
-- ever wrote them — they showed up in dropdowns and filters as states
-- the system "supports" when nothing actually transitions into them.
-- Postgres needs the recreate-and-swap dance to drop enum values.

-- Defensive: convert any stray rows currently in dead states back to a
-- safe state. We just wiped data pre-launch so this is a no-op, but the
-- guard keeps the migration safe on any environment where data exists.
UPDATE "BomList" SET "status" = 'REJECTED' WHERE "status" = 'CANCELLED';
UPDATE "BomList" SET "status" = 'ROUTED'   WHERE "status" = 'RECEIVED';

-- Recreate the enum without the dead values.
CREATE TYPE "BomListStatus_new" AS ENUM (
  'DRAFT', 'SUBMITTED', 'MANAGER_APPROVED', 'TECH_APPROVED', 'CEO_APPROVED', 'ROUTED', 'REJECTED'
);
ALTER TABLE "BomList"
  ALTER COLUMN "status" DROP DEFAULT,
  ALTER COLUMN "status" TYPE "BomListStatus_new"
    USING ("status"::text::"BomListStatus_new"),
  ALTER COLUMN "status" SET DEFAULT 'DRAFT'::"BomListStatus_new";
DROP TYPE "BomListStatus";
ALTER TYPE "BomListStatus_new" RENAME TO "BomListStatus";

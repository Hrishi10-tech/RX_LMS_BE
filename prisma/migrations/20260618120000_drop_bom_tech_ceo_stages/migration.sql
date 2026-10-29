-- BOM single-stage approval cleanup.
-- The BOM no longer has tech-head / CEO approval stages of its own: one
-- manager-or-admin sign-off approves and routes the whole BOM. Any spawned
-- indent carries its own tech/CEO/finance cycle downstream. This drops the
-- now-dead BomListStatus enum values + the per-stage tech/ceo approval
-- stamp columns. Verified pre-migration: 0 rows in TECH_APPROVED/CEO_APPROVED
-- and 0 rows carrying tech/ceo stamps, so the cast + column drops are lossless.

-- AlterEnum
BEGIN;
CREATE TYPE "BomListStatus_new" AS ENUM ('DRAFT', 'SUBMITTED', 'MANAGER_APPROVED', 'ROUTED', 'REJECTED');
ALTER TABLE "BomList" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "BomList" ALTER COLUMN "status" TYPE "BomListStatus_new" USING ("status"::text::"BomListStatus_new");
ALTER TYPE "BomListStatus" RENAME TO "BomListStatus_old";
ALTER TYPE "BomListStatus_new" RENAME TO "BomListStatus";
DROP TYPE "BomListStatus_old";
ALTER TABLE "BomList" ALTER COLUMN "status" SET DEFAULT 'DRAFT';
COMMIT;

-- DropForeignKey
ALTER TABLE "BomList" DROP CONSTRAINT "BomList_ceoApprovedById_fkey";

-- DropForeignKey
ALTER TABLE "BomList" DROP CONSTRAINT "BomList_techApprovedById_fkey";

-- AlterTable
ALTER TABLE "BomList" DROP COLUMN "ceoApprovedAt",
DROP COLUMN "ceoApprovedById",
DROP COLUMN "techApprovedAt",
DROP COLUMN "techApprovedById";

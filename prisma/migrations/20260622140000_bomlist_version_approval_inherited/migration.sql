-- Phase 2: edit-after-route + versioning for BOM Lists.
-- `version` — revision counter, bumped on each creator revise() of a ROUTED BOM.
-- `approvalInherited` — when true, the next submit() auto-routes (inherits the
--   prior manager sign-off) instead of re-entering the approval queue.
-- Both have defaults, so existing rows backfill safely with no data loss.

-- AlterTable
ALTER TABLE "BomList" ADD COLUMN     "approvalInherited" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 1;

-- Depreciation: disposal, opening balances, and the master on/off switch.
--
-- Hand-written rather than taken straight from `prisma migrate diff`: that diff
-- also picked up five statements belonging to pre-existing drift in this
-- database (dropping ComponentRequest_labId_idx and User_labId_idx, and adding
-- three department/status indexes on FixedAsset and InventoryItem). Those are
-- somebody else's pending change, so applying them here would smuggle an
-- unrelated schema edit into a depreciation migration. Only the four changes
-- below are ours.

-- 1. Opening balance flag on a depreciation entry.
--    Assets bought before go-live start at full cost with zero accumulated
--    depreciation, which overstates the register. Recording the prior figure
--    as a real (flagged) entry means the catch-up loop resumes from it
--    automatically, and the auditor can see where the opening number came from.
ALTER TABLE "DepreciationEntry" ADD COLUMN "isOpeningBalance" BOOLEAN NOT NULL DEFAULT false;

-- 2. Disposal on a fixed asset.
--    Depreciation now stops at disposal; it previously did not, so a scrapped
--    asset kept accruing a monthly charge down to its salvage value. The book
--    value is snapshot at the moment of disposal so the reported gain/loss
--    cannot drift if `currentValue` is later corrected.
ALTER TABLE "FixedAsset"
  ADD COLUMN "disposedAt"        TIMESTAMP(3),
  ADD COLUMN "disposedById"      TEXT,
  ADD COLUMN "disposalProceeds"  DECIMAL(14,2),
  ADD COLUMN "disposalBookValue" DECIMAL(14,2),
  ADD COLUMN "disposalGainLoss"  DECIMAL(14,2),
  ADD COLUMN "disposalNote"      TEXT;

ALTER TABLE "FixedAsset"
  ADD CONSTRAINT "FixedAsset_disposedById_fkey"
  FOREIGN KEY ("disposedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 3. The master switch. Single row, same shape as BackupConfig. In the
--    database rather than an env var because Finance flips it from the
--    dashboard and the monthly cron must see it without a redeploy.
CREATE TABLE "DepreciationConfig" (
    "id"          TEXT NOT NULL,
    "enabled"     BOOLEAN NOT NULL DEFAULT true,
    "changedAt"   TIMESTAMP(3),
    "changedById" TEXT,
    "note"        TEXT,
    "updatedAt"   TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DepreciationConfig_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "DepreciationConfig"
  ADD CONSTRAINT "DepreciationConfig_changedById_fkey"
  FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. Index for the disposal register view (list what was disposed, newest
--    first) and so the posting job's "exclude disposed" filter is cheap.
CREATE INDEX "FixedAsset_disposedAt_idx" ON "FixedAsset"("disposedAt");

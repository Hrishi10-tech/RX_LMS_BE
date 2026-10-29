-- CreateEnum
CREATE TYPE "DepreciationMethod" AS ENUM ('STRAIGHT_LINE', 'DECLINING_BALANCE', 'DOUBLE_DECLINING', 'WRITTEN_DOWN_VALUE', 'NONE');

-- AlterTable
ALTER TABLE "FixedAsset" ADD COLUMN     "depreciationMethod" "DepreciationMethod",
ADD COLUMN     "depreciationStartDate" TIMESTAMP(3),
ADD COLUMN     "salvageValue" DECIMAL(14,2),
ADD COLUMN     "usefulLifeMonths" INTEGER;

-- CreateTable
CREATE TABLE "DepreciationEntry" (
    "id" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "accumulatedAfter" DECIMAL(14,2) NOT NULL,
    "bookValueAfter" DECIMAL(14,2) NOT NULL,
    "method" "DepreciationMethod" NOT NULL,
    "postedById" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DepreciationEntry_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CategoryDepreciationDefault" (
    "category" "AssetCategory" NOT NULL,
    "usefulLifeMonths" INTEGER NOT NULL,
    "salvageValuePercent" DECIMAL(5,2) NOT NULL DEFAULT 0,
    "depreciationMethod" "DepreciationMethod" NOT NULL DEFAULT 'STRAIGHT_LINE',
    "legalReference" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategoryDepreciationDefault_pkey" PRIMARY KEY ("category")
);

-- CreateIndex
CREATE INDEX "DepreciationEntry_assetId_idx" ON "DepreciationEntry"("assetId");

-- CreateIndex
CREATE INDEX "DepreciationEntry_periodEnd_idx" ON "DepreciationEntry"("periodEnd");

-- CreateIndex
CREATE UNIQUE INDEX "DepreciationEntry_assetId_periodEnd_key" ON "DepreciationEntry"("assetId", "periodEnd");

-- AddForeignKey
ALTER TABLE "DepreciationEntry" ADD CONSTRAINT "DepreciationEntry_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "FixedAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DepreciationEntry" ADD CONSTRAINT "DepreciationEntry_postedById_fkey" FOREIGN KEY ("postedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


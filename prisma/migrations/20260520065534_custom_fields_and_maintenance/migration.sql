-- AlterTable
ALTER TABLE "FixedAsset" ADD COLUMN     "maintenanceIntervalDays" INTEGER,
ADD COLUMN     "nextMaintenanceDueAt" TIMESTAMP(3),
ADD COLUMN     "warrantyExpiresAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "FixedAssetCustomField" (
    "id" TEXT NOT NULL,
    "category" "AssetCategory" NOT NULL,
    "name" TEXT NOT NULL,
    "fieldType" TEXT NOT NULL,
    "options" TEXT[],
    "required" BOOLEAN NOT NULL DEFAULT false,
    "order" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FixedAssetCustomField_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FixedAssetCustomFieldValue" (
    "fieldId" TEXT NOT NULL,
    "assetId" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "FixedAssetCustomFieldValue_pkey" PRIMARY KEY ("fieldId","assetId")
);

-- CreateTable
CREATE TABLE "FixedAssetMaintenance" (
    "id" TEXT NOT NULL,
    "fixedAssetId" TEXT NOT NULL,
    "performedById" TEXT NOT NULL,
    "performedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notes" TEXT,
    "nextDueSnapshot" TIMESTAMP(3),

    CONSTRAINT "FixedAssetMaintenance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FixedAssetCustomField_category_idx" ON "FixedAssetCustomField"("category");

-- CreateIndex
CREATE UNIQUE INDEX "FixedAssetCustomField_category_name_key" ON "FixedAssetCustomField"("category", "name");

-- CreateIndex
CREATE INDEX "FixedAssetCustomFieldValue_assetId_idx" ON "FixedAssetCustomFieldValue"("assetId");

-- CreateIndex
CREATE INDEX "FixedAssetMaintenance_fixedAssetId_performedAt_idx" ON "FixedAssetMaintenance"("fixedAssetId", "performedAt" DESC);

-- AddForeignKey
ALTER TABLE "FixedAssetCustomFieldValue" ADD CONSTRAINT "FixedAssetCustomFieldValue_fieldId_fkey" FOREIGN KEY ("fieldId") REFERENCES "FixedAssetCustomField"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetCustomFieldValue" ADD CONSTRAINT "FixedAssetCustomFieldValue_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "FixedAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetMaintenance" ADD CONSTRAINT "FixedAssetMaintenance_fixedAssetId_fkey" FOREIGN KEY ("fixedAssetId") REFERENCES "FixedAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetMaintenance" ADD CONSTRAINT "FixedAssetMaintenance_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


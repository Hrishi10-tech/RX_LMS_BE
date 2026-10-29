-- AlterEnum
ALTER TYPE "FixedAssetApprovalStatus" ADD VALUE 'DRAFT';

-- AlterTable
ALTER TABLE "FixedAsset" ADD COLUMN     "custodianLabel" TEXT,
ADD COLUMN     "lastMaintenanceDayNotifiedAt" TIMESTAMP(3),
ADD COLUMN     "notifiedMaintenance14DaysBefore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notifiedMaintenance7DaysBefore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notifiedWarranty30DaysBefore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "notifiedWarranty7DaysBefore" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "videos" TEXT[];

-- CreateTable
CREATE TABLE "AssetLocation" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "departmentId" TEXT,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AssetLocation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AssetLocation_name_key" ON "AssetLocation"("name");

-- CreateIndex
CREATE INDEX "AssetLocation_departmentId_idx" ON "AssetLocation"("departmentId");

-- CreateIndex
CREATE INDEX "AssetLocation_isActive_idx" ON "AssetLocation"("isActive");

-- AddForeignKey
ALTER TABLE "AssetLocation" ADD CONSTRAINT "AssetLocation_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;

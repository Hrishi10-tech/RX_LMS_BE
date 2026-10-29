-- AlterTable
ALTER TABLE "FixedAsset" ADD COLUMN     "locationId" TEXT;

-- CreateIndex
CREATE INDEX "FixedAsset_locationId_idx" ON "FixedAsset"("locationId");

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "AssetLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;


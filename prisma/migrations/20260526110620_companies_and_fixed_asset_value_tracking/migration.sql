-- CreateEnum
CREATE TYPE "FixedAssetType" AS ENUM ('TANGIBLE', 'INTANGIBLE');

-- CreateEnum
CREATE TYPE "AssetOwnership" AS ENUM ('OWNED', 'SHARED');

-- AlterTable
ALTER TABLE "FixedAsset" ADD COLUMN     "assetType" "FixedAssetType" NOT NULL DEFAULT 'TANGIBLE',
ADD COLUMN     "companyId" TEXT,
ADD COLUMN     "currentValue" DECIMAL(14,2),
ADD COLUMN     "ownership" "AssetOwnership" NOT NULL DEFAULT 'OWNED',
ADD COLUMN     "purchaseDate" TIMESTAMP(3),
ADD COLUMN     "purchaseValue" DECIMAL(14,2);

-- CreateTable
CREATE TABLE "Company" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT,
    "isOwn" BOOLEAN NOT NULL DEFAULT true,
    "description" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Company_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Company_name_key" ON "Company"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Company_code_key" ON "Company"("code");

-- CreateIndex
CREATE INDEX "FixedAsset_companyId_idx" ON "FixedAsset"("companyId");

-- CreateIndex
CREATE INDEX "FixedAsset_assetType_idx" ON "FixedAsset"("assetType");

-- CreateIndex
CREATE INDEX "FixedAsset_ownership_idx" ON "FixedAsset"("ownership");

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


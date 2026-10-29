-- CreateEnum
CREATE TYPE "FixedAssetEventType" AS ENUM ('CREATED', 'UPDATED', 'CUSTODIAN_TRANSFERRED', 'CONDITION_CHANGED', 'PHOTO_ADDED', 'PHOTO_REMOVED', 'APPROVAL_REQUESTED', 'APPROVED', 'REJECTED', 'MAINTENANCE_LOGGED', 'MAINTENANCE_DUE');

-- CreateTable
CREATE TABLE "FixedAssetEvent" (
    "id" TEXT NOT NULL,
    "fixedAssetId" TEXT NOT NULL,
    "eventType" "FixedAssetEventType" NOT NULL,
    "performedById" TEXT NOT NULL,
    "diff" JSONB,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FixedAssetEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FixedAssetEvent_fixedAssetId_createdAt_idx" ON "FixedAssetEvent"("fixedAssetId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "FixedAssetEvent_performedById_idx" ON "FixedAssetEvent"("performedById");

-- AddForeignKey
ALTER TABLE "FixedAssetEvent" ADD CONSTRAINT "FixedAssetEvent_fixedAssetId_fkey" FOREIGN KEY ("fixedAssetId") REFERENCES "FixedAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetEvent" ADD CONSTRAINT "FixedAssetEvent_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


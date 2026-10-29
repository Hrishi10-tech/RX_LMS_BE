-- CreateEnum
CREATE TYPE "FixedAssetProposalType" AS ENUM ('CREATE', 'UPDATE', 'TRANSFER');

-- CreateEnum
CREATE TYPE "FixedAssetApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "FixedAssetApproval" (
    "id" TEXT NOT NULL,
    "fixedAssetId" TEXT,
    "proposalType" "FixedAssetProposalType" NOT NULL,
    "proposedChanges" JSONB NOT NULL,
    "status" "FixedAssetApprovalStatus" NOT NULL DEFAULT 'PENDING',
    "requestedById" TEXT NOT NULL,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewerComment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FixedAssetApproval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FixedAssetApproval_status_createdAt_idx" ON "FixedAssetApproval"("status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "FixedAssetApproval_fixedAssetId_idx" ON "FixedAssetApproval"("fixedAssetId");

-- CreateIndex
CREATE INDEX "FixedAssetApproval_requestedById_idx" ON "FixedAssetApproval"("requestedById");

-- AddForeignKey
ALTER TABLE "FixedAssetApproval" ADD CONSTRAINT "FixedAssetApproval_fixedAssetId_fkey" FOREIGN KEY ("fixedAssetId") REFERENCES "FixedAsset"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetApproval" ADD CONSTRAINT "FixedAssetApproval_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAssetApproval" ADD CONSTRAINT "FixedAssetApproval_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


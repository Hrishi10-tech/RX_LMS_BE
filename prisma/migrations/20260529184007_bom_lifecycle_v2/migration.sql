-- AlterEnum
ALTER TYPE "BomListStatus" ADD VALUE 'MANAGER_APPROVED';
ALTER TYPE "BomListStatus" ADD VALUE 'TECH_APPROVED';
ALTER TYPE "BomListStatus" ADD VALUE 'CEO_APPROVED';
ALTER TYPE "BomListStatus" ADD VALUE 'ROUTED';
ALTER TYPE "BomListStatus" ADD VALUE 'RECEIVED';
ALTER TYPE "BomListStatus" ADD VALUE 'REJECTED';
ALTER TYPE "BomListStatus" ADD VALUE 'CANCELLED';

-- AlterTable
ALTER TABLE "BomList"
  ADD COLUMN "managerApprovedById"   TEXT,
  ADD COLUMN "managerApprovedAt"     TIMESTAMP(3),
  ADD COLUMN "techApprovedById"      TEXT,
  ADD COLUMN "techApprovedAt"        TIMESTAMP(3),
  ADD COLUMN "ceoApprovedById"       TEXT,
  ADD COLUMN "ceoApprovedAt"         TIMESTAMP(3),
  ADD COLUMN "routedAt"              TIMESTAMP(3),
  ADD COLUMN "receivedAt"            TIMESTAMP(3),
  ADD COLUMN "estimatedGrandTotal"   DECIMAL(14,2),
  ADD COLUMN "procurementSubtotal"   DECIMAL(14,2),
  ADD COLUMN "rejectedById"          TEXT,
  ADD COLUMN "rejectedAt"            TIMESTAMP(3),
  ADD COLUMN "rejectionReason"       TEXT,
  ADD COLUMN "rejectionStage"        TEXT;

-- CreateTable
CREATE TABLE "BomListAuditEntry" (
  "id"            TEXT NOT NULL,
  "bomListId"     TEXT NOT NULL,
  "action"        TEXT NOT NULL,
  "performedById" TEXT,
  "notes"         TEXT,
  "diff"          JSONB,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "BomListAuditEntry_pkey" PRIMARY KEY ("id")
);

-- Indexes
CREATE INDEX "BomListAuditEntry_bomListId_createdAt_idx" ON "BomListAuditEntry"("bomListId", "createdAt" DESC);
CREATE INDEX "BomList_status_createdAt_idx" ON "BomList"("status", "createdAt" DESC);

-- Foreign keys
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_managerApprovedById_fkey" FOREIGN KEY ("managerApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_techApprovedById_fkey"    FOREIGN KEY ("techApprovedById")    REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_ceoApprovedById_fkey"     FOREIGN KEY ("ceoApprovedById")     REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_rejectedById_fkey"        FOREIGN KEY ("rejectedById")        REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "BomListAuditEntry" ADD CONSTRAINT "BomListAuditEntry_bomListId_fkey"     FOREIGN KEY ("bomListId")     REFERENCES "BomList"("id") ON DELETE CASCADE  ON UPDATE CASCADE;
ALTER TABLE "BomListAuditEntry" ADD CONSTRAINT "BomListAuditEntry_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "User"("id")    ON DELETE SET NULL ON UPDATE CASCADE;

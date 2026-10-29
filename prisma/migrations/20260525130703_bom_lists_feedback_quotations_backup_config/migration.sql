-- CreateEnum
CREATE TYPE "QuotationStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "BomListStatus" AS ENUM ('DRAFT', 'SUBMITTED');

-- CreateEnum
CREATE TYPE "FeedbackStatus" AS ENUM ('NEW', 'SEEN', 'RESOLVED');

-- DropIndex
DROP INDEX "ComponentRequest_serialNo_key";

-- DropIndex
DROP INDEX "Indent_serialNo_key";

-- DropIndex
DROP INDEX "User_email_key";

-- AlterTable
ALTER TABLE "ComponentRequest" ADD COLUMN     "bomListId" TEXT,
ADD COLUMN     "issuedById" TEXT;

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "bomListId" TEXT,
ADD COLUMN     "ceoApprovedAtAmount" DECIMAL(14,2),
ADD COLUMN     "techApprovedAtAmount" DECIMAL(14,2);

-- AlterTable
ALTER TABLE "IndentItem" ADD COLUMN     "assignedToUserQty" DECIMAL(14,2),
ADD COLUMN     "originalQty" DECIMAL(14,2),
ADD COLUMN     "originalUnitAmount" DECIMAL(14,2);

-- AlterTable
ALTER TABLE "VendorAllocation" ADD COLUMN     "quotationId" TEXT;

-- CreateTable
CREATE TABLE "Quotation" (
    "id" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "QuotationStatus" NOT NULL DEFAULT 'DRAFT',
    "grandTotal" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "notes" TEXT,
    "submittedById" TEXT,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Quotation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "QuotationItem" (
    "id" TEXT NOT NULL,
    "quotationId" TEXT NOT NULL,
    "indentItemId" TEXT NOT NULL,
    "qty" DECIMAL(14,2) NOT NULL,
    "unitAmount" DECIMAL(14,2) NOT NULL,
    "total" DECIMAL(14,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "QuotationItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BackupConfig" (
    "id" TEXT NOT NULL,
    "encryptedServiceAccount" TEXT,
    "iv" TEXT,
    "authTag" TEXT,
    "folderId" TEXT,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "lastBackupAt" TIMESTAMP(3),
    "lastBackupFilename" TEXT,
    "lastBackupSizeBytes" INTEGER,
    "lastBackupResult" TEXT,
    "lastBackupDriveFileId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BackupConfig_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BomList" (
    "id" TEXT NOT NULL,
    "serialNo" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "BomListStatus" NOT NULL DEFAULT 'DRAFT',
    "projectId" TEXT,
    "departmentId" TEXT NOT NULL,
    "nature" "Nature" NOT NULL DEFAULT 'TEMPORARY',
    "durationValue" INTEGER NOT NULL DEFAULT 1,
    "durationUnit" "DurationUnit" NOT NULL DEFAULT 'DAYS',
    "createdById" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "BomList_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BomListItem" (
    "id" TEXT NOT NULL,
    "bomListId" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "qty" DECIMAL(14,2) NOT NULL,
    "nature" "Nature" NOT NULL DEFAULT 'PERMANENT',
    "purpose" TEXT,
    "estimatedUnitAmount" DECIMAL(14,2),
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BomListItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "BomListResponsiblePerson" (
    "bomListId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,

    CONSTRAINT "BomListResponsiblePerson_pkey" PRIMARY KEY ("bomListId","userId")
);

-- CreateTable
CREATE TABLE "BomListCustomItem" (
    "id" TEXT NOT NULL,
    "bomListId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "qty" DECIMAL(14,2) NOT NULL,
    "unit" TEXT NOT NULL,
    "estimatedUnitAmount" DECIMAL(14,2),
    "category" "ComponentCategory",
    "description" TEXT,
    "partNumber" TEXT,
    "url" TEXT,
    "purpose" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BomListCustomItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Feedback" (
    "id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "attachmentPath" TEXT,
    "attachmentMime" TEXT,
    "status" "FeedbackStatus" NOT NULL DEFAULT 'NEW',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Feedback_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Quotation_indentId_status_idx" ON "Quotation"("indentId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "Quotation_indentId_version_key" ON "Quotation"("indentId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "QuotationItem_quotationId_indentItemId_key" ON "QuotationItem"("quotationId", "indentItemId");

-- CreateIndex
CREATE INDEX "BomList_createdById_status_createdAt_idx" ON "BomList"("createdById", "status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "BomList_departmentId_idx" ON "BomList"("departmentId");

-- CreateIndex
CREATE INDEX "BomList_deletedAt_idx" ON "BomList"("deletedAt");

-- CreateIndex
CREATE INDEX "BomListItem_inventoryItemId_idx" ON "BomListItem"("inventoryItemId");

-- CreateIndex
CREATE UNIQUE INDEX "BomListItem_bomListId_inventoryItemId_key" ON "BomListItem"("bomListId", "inventoryItemId");

-- CreateIndex
CREATE INDEX "BomListCustomItem_bomListId_idx" ON "BomListCustomItem"("bomListId");

-- CreateIndex
CREATE INDEX "Feedback_createdAt_idx" ON "Feedback"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "Feedback_status_createdAt_idx" ON "Feedback"("status", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "ComponentRequest_bomListId_idx" ON "ComponentRequest"("bomListId");

-- CreateIndex
CREATE INDEX "Indent_bomListId_idx" ON "Indent"("bomListId");

-- CreateIndex
CREATE INDEX "VendorAllocation_quotationId_idx" ON "VendorAllocation"("quotationId");

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_issuedById_fkey" FOREIGN KEY ("issuedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Quotation" ADD CONSTRAINT "Quotation_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuotationItem" ADD CONSTRAINT "QuotationItem_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "QuotationItem" ADD CONSTRAINT "QuotationItem_indentItemId_fkey" FOREIGN KEY ("indentItemId") REFERENCES "IndentItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorAllocation" ADD CONSTRAINT "VendorAllocation_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomList" ADD CONSTRAINT "BomList_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListItem" ADD CONSTRAINT "BomListItem_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListItem" ADD CONSTRAINT "BomListItem_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListResponsiblePerson" ADD CONSTRAINT "BomListResponsiblePerson_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListResponsiblePerson" ADD CONSTRAINT "BomListResponsiblePerson_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListCustomItem" ADD CONSTRAINT "BomListCustomItem_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Feedback" ADD CONSTRAINT "Feedback_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


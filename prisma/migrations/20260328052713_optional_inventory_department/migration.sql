/*
  Warnings:

  - The values [ON_THE_WAY] on the enum `IndentStatus` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the column `departmentId` on the `Project` table. All the data in the column will be lost.
  - You are about to drop the `Invite` table. If the table is not empty, all the data it contains will be lost.

*/
-- CreateEnum
CREATE TYPE "ItemDisposition" AS ENUM ('IN_USE', 'EMBEDDED', 'CONSUMED', 'DAMAGED', 'LONG_TERM_LOAN', 'RETURNED_GOOD', 'RETURNED_DAMAGED', 'DISPOSED');

-- CreateEnum
CREATE TYPE "InventoryEventType" AS ENUM ('STOCK_IN', 'STOCK_OUT', 'RETURN', 'DISPOSITION_CHANGE', 'ADJUSTMENT', 'DISPOSAL');

-- CreateEnum
CREATE TYPE "POStatus" AS ENUM ('DRAFT', 'FINALIZED', 'SENT_TO_VENDOR', 'FULFILLED');

-- CreateEnum
CREATE TYPE "AssetCategory" AS ENUM ('MACHINERIES', 'RND_EQUIPMENT', 'FURNITURE_FIXTURES', 'COMPUTERS_IT', 'TOOLS_SMALL_INSTRUMENTS', 'SAFETY_EQUIPMENT', 'INVENTORY_COMPONENTS');

-- CreateEnum
CREATE TYPE "AssetCondition" AS ENUM ('WORKING', 'NEEDS_REPAIR', 'DAMAGED', 'DISPOSED');

-- AlterEnum
BEGIN;
CREATE TYPE "IndentStatus_new" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'QUOTATION_IN_PROGRESS', 'PO_CREATED', 'AWAITING_PAYMENT', 'PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED');
ALTER TABLE "Indent" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Indent" ALTER COLUMN "status" TYPE "IndentStatus_new" USING ("status"::text::"IndentStatus_new");
ALTER TYPE "IndentStatus" RENAME TO "IndentStatus_old";
ALTER TYPE "IndentStatus_new" RENAME TO "IndentStatus";
DROP TYPE "IndentStatus_old";
ALTER TABLE "Indent" ALTER COLUMN "status" SET DEFAULT 'PENDING';
COMMIT;

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'REMINDER';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "RequestStatus" ADD VALUE 'DISPOSED';
ALTER TYPE "RequestStatus" ADD VALUE 'EMBEDDED';
ALTER TYPE "RequestStatus" ADD VALUE 'CONSUMED';

-- DropForeignKey
ALTER TABLE "Project" DROP CONSTRAINT "Project_departmentId_fkey";

-- AlterTable
ALTER TABLE "ComponentRequest" ADD COLUMN     "disposition" "ItemDisposition",
ADD COLUMN     "dispositionDate" TIMESTAMP(3),
ADD COLUMN     "dispositionNotes" TEXT,
ADD COLUMN     "issuedConfirmedAt" TIMESTAMP(3),
ADD COLUMN     "qtyIssued" DOUBLE PRECISION;

-- AlterTable
ALTER TABLE "ConversationMember" ADD COLUMN     "isPinned" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "actualDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "cancellationReason" TEXT,
ADD COLUMN     "currentHolder" TEXT,
ADD COLUMN     "expectedDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "holderSince" TIMESTAMP(3),
ADD COLUMN     "vendorContact" TEXT,
ADD COLUMN     "vendorName" TEXT;

-- AlterTable
ALTER TABLE "InventoryItem" ADD COLUMN     "totalDisposed" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "totalIssued" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "totalReceived" DOUBLE PRECISION NOT NULL DEFAULT 0,
ADD COLUMN     "totalReturned" DOUBLE PRECISION NOT NULL DEFAULT 0,
ALTER COLUMN "departmentId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "isPinned" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "reactions" JSONB,
ADD COLUMN     "starredBy" TEXT[];

-- AlterTable
ALTER TABLE "Project" DROP COLUMN "departmentId";

-- DropTable
DROP TABLE "Invite";

-- CreateTable
CREATE TABLE "IndentStatusLog" (
    "id" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT NOT NULL,
    "changedById" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IndentStatusLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseOrder" (
    "id" TEXT NOT NULL,
    "poNumber" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL,
    "vendorContact" TEXT,
    "vendorEmail" TEXT,
    "vendorAddress" TEXT,
    "subtotal" DOUBLE PRECISION NOT NULL,
    "tax" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "shipping" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "grandTotal" DOUBLE PRECISION NOT NULL,
    "currency" TEXT NOT NULL,
    "paymentTerms" TEXT,
    "deliveryTerms" TEXT,
    "expectedDate" TIMESTAMP(3),
    "notes" TEXT,
    "status" "POStatus" NOT NULL DEFAULT 'DRAFT',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseOrder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchaseOrderItem" (
    "id" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "indentItemId" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "qty" DOUBLE PRECISION NOT NULL,
    "unit" TEXT NOT NULL,
    "unitPrice" DOUBLE PRECISION NOT NULL,
    "total" DOUBLE PRECISION NOT NULL,
    "url" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PurchaseOrderItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FixedAsset" (
    "id" TEXT NOT NULL,
    "assetTag" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" "AssetCategory" NOT NULL,
    "departmentId" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "custodianId" TEXT,
    "condition" "AssetCondition" NOT NULL DEFAULT 'WORKING',
    "pictures" TEXT[],
    "remarks" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FixedAsset_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "InventoryEvent" (
    "id" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "eventType" "InventoryEventType" NOT NULL,
    "quantityChange" DOUBLE PRECISION NOT NULL,
    "stockAfter" DOUBLE PRECISION NOT NULL,
    "componentRequestId" TEXT,
    "indentId" TEXT,
    "disposition" "ItemDisposition",
    "performedById" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorAllocation" (
    "id" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "indentItemId" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL,
    "vendorContact" TEXT,
    "allocatedQty" DOUBLE PRECISION NOT NULL,
    "unitPrice" DOUBLE PRECISION,
    "total" DOUBLE PRECISION,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorAllocation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorCode" (
    "id" TEXT NOT NULL,
    "vendorCode" TEXT NOT NULL,
    "vendorName" TEXT NOT NULL,
    "productDealt" TEXT,
    "vendorType" TEXT,
    "location" TEXT,
    "email" TEXT,
    "contactNo" TEXT,
    "contactPerson" TEXT,
    "category" TEXT NOT NULL DEFAULT 'DOMESTIC',
    "section" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorEditHistory" (
    "id" TEXT NOT NULL,
    "vendorCodeId" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "oldValue" TEXT,
    "newValue" TEXT,
    "editedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorEditHistory_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VendorForm" (
    "id" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VendorForm_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UploadBatch" (
    "id" TEXT NOT NULL,
    "uploadedById" TEXT NOT NULL,
    "itemCount" INTEGER NOT NULL,
    "itemIds" TEXT[],
    "fileName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UploadBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomColumn" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fieldType" TEXT NOT NULL DEFAULT 'text',
    "createdById" TEXT NOT NULL,
    "visibility" TEXT NOT NULL DEFAULT 'private',
    "visibleToRoles" TEXT[],
    "visibleToDepts" TEXT[],
    "filterOptions" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomColumn_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CustomColumnValue" (
    "id" TEXT NOT NULL,
    "customColumnId" TEXT NOT NULL,
    "inventoryItemId" TEXT NOT NULL,
    "value" TEXT NOT NULL,

    CONSTRAINT "CustomColumnValue_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "IndentStatusLog_indentId_idx" ON "IndentStatusLog"("indentId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseOrder_poNumber_key" ON "PurchaseOrder"("poNumber");

-- CreateIndex
CREATE UNIQUE INDEX "FixedAsset_assetTag_key" ON "FixedAsset"("assetTag");

-- CreateIndex
CREATE INDEX "FixedAsset_category_idx" ON "FixedAsset"("category");

-- CreateIndex
CREATE INDEX "FixedAsset_condition_idx" ON "FixedAsset"("condition");

-- CreateIndex
CREATE INDEX "FixedAsset_departmentId_idx" ON "FixedAsset"("departmentId");

-- CreateIndex
CREATE INDEX "InventoryEvent_inventoryItemId_idx" ON "InventoryEvent"("inventoryItemId");

-- CreateIndex
CREATE INDEX "InventoryEvent_eventType_idx" ON "InventoryEvent"("eventType");

-- CreateIndex
CREATE INDEX "InventoryEvent_createdAt_idx" ON "InventoryEvent"("createdAt");

-- CreateIndex
CREATE INDEX "VendorAllocation_indentId_idx" ON "VendorAllocation"("indentId");

-- CreateIndex
CREATE INDEX "VendorCode_category_idx" ON "VendorCode"("category");

-- CreateIndex
CREATE INDEX "VendorCode_vendorCode_idx" ON "VendorCode"("vendorCode");

-- CreateIndex
CREATE INDEX "VendorEditHistory_vendorCodeId_idx" ON "VendorEditHistory"("vendorCodeId");

-- CreateIndex
CREATE INDEX "VendorEditHistory_createdAt_idx" ON "VendorEditHistory"("createdAt");

-- CreateIndex
CREATE INDEX "VendorForm_uploadedById_idx" ON "VendorForm"("uploadedById");

-- CreateIndex
CREATE INDEX "VendorForm_createdAt_idx" ON "VendorForm"("createdAt");

-- CreateIndex
CREATE INDEX "UploadBatch_uploadedById_idx" ON "UploadBatch"("uploadedById");

-- CreateIndex
CREATE INDEX "UploadBatch_createdAt_idx" ON "UploadBatch"("createdAt");

-- CreateIndex
CREATE INDEX "CustomColumn_createdById_idx" ON "CustomColumn"("createdById");

-- CreateIndex
CREATE INDEX "CustomColumnValue_inventoryItemId_idx" ON "CustomColumnValue"("inventoryItemId");

-- CreateIndex
CREATE UNIQUE INDEX "CustomColumnValue_customColumnId_inventoryItemId_key" ON "CustomColumnValue"("customColumnId", "inventoryItemId");

-- AddForeignKey
ALTER TABLE "IndentStatusLog" ADD CONSTRAINT "IndentStatusLog_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "IndentStatusLog" ADD CONSTRAINT "IndentStatusLog_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrder" ADD CONSTRAINT "PurchaseOrder_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseOrderItem" ADD CONSTRAINT "PurchaseOrderItem_purchaseOrderId_fkey" FOREIGN KEY ("purchaseOrderId") REFERENCES "PurchaseOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FixedAsset" ADD CONSTRAINT "FixedAsset_custodianId_fkey" FOREIGN KEY ("custodianId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryEvent" ADD CONSTRAINT "InventoryEvent_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryEvent" ADD CONSTRAINT "InventoryEvent_componentRequestId_fkey" FOREIGN KEY ("componentRequestId") REFERENCES "ComponentRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryEvent" ADD CONSTRAINT "InventoryEvent_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "InventoryEvent" ADD CONSTRAINT "InventoryEvent_performedById_fkey" FOREIGN KEY ("performedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorAllocation" ADD CONSTRAINT "VendorAllocation_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorAllocation" ADD CONSTRAINT "VendorAllocation_indentItemId_fkey" FOREIGN KEY ("indentItemId") REFERENCES "IndentItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorEditHistory" ADD CONSTRAINT "VendorEditHistory_editedById_fkey" FOREIGN KEY ("editedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorForm" ADD CONSTRAINT "VendorForm_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "UploadBatch" ADD CONSTRAINT "UploadBatch_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomColumn" ADD CONSTRAINT "CustomColumn_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomColumnValue" ADD CONSTRAINT "CustomColumnValue_customColumnId_fkey" FOREIGN KEY ("customColumnId") REFERENCES "CustomColumn"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomColumnValue" ADD CONSTRAINT "CustomColumnValue_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

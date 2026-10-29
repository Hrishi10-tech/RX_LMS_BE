-- Phase 2: Float→Decimal, soft-delete, composite indexes, onDelete tightening, status enums
-- See plan: /Users/vaibhavadarani/.claude/plans/greedy-twirling-mountain.md Phase 2

-- CreateEnum
CREATE TYPE "InventoryStatus" AS ENUM ('OUT_OF_STOCK', 'LOW_STOCK', 'AVAILABLE');

-- CreateEnum
CREATE TYPE "MessageStatus" AS ENUM ('SENT', 'DELIVERED', 'READ');

-- CreateEnum
CREATE TYPE "ConversationType" AS ENUM ('DIRECT', 'GROUP');

-- DropForeignKey (tightening to RESTRICT)
ALTER TABLE "ComponentRequest" DROP CONSTRAINT "ComponentRequest_approvedById_fkey";
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_approvedById_fkey";
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_ceoApprovedById_fkey";
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_paidById_fkey";
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_techApprovedById_fkey";

-- ComponentRequest: Float -> Decimal, add deletedAt
ALTER TABLE "ComponentRequest" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ALTER COLUMN "qtyRequested" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "qtyIssued" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "qtyShortfall" SET DATA TYPE DECIMAL(14,2);

-- Conversation.type: String -> ConversationType (data: 'direct', 'group' lowercase -> uppercase)
UPDATE "Conversation" SET "type" = UPPER("type");
ALTER TABLE "Conversation" ALTER COLUMN "type" SET DATA TYPE "ConversationType" USING "type"::"ConversationType";

-- Indent: Float -> Decimal, add deletedAt
ALTER TABLE "Indent" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ALTER COLUMN "grandTotal" SET DATA TYPE DECIMAL(14,2);

-- IndentItem: Float -> Decimal
ALTER TABLE "IndentItem" ALTER COLUMN "qty" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "unitAmount" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "total" SET DATA TYPE DECIMAL(14,2);

-- IndentStatusLog: fromStatus/toStatus String -> IndentStatus (values already match enum)
ALTER TABLE "IndentStatusLog" ALTER COLUMN "fromStatus" SET DATA TYPE "IndentStatus" USING "fromStatus"::"IndentStatus";
ALTER TABLE "IndentStatusLog" ALTER COLUMN "toStatus" SET DATA TYPE "IndentStatus" USING "toStatus"::"IndentStatus";

-- InventoryEvent: Float -> Decimal
ALTER TABLE "InventoryEvent" ALTER COLUMN "quantityChange" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "stockAfter" SET DATA TYPE DECIMAL(14,2);

-- InventoryItem: Float -> Decimal, status String? -> InventoryStatus?, add deletedAt
ALTER TABLE "InventoryItem" ADD COLUMN     "deletedAt" TIMESTAMP(3),
ALTER COLUMN "stock" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "totalDisposed" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "totalIssued" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "totalReceived" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "totalReturned" SET DATA TYPE DECIMAL(14,2);
ALTER TABLE "InventoryItem" ALTER COLUMN "status" SET DATA TYPE "InventoryStatus" USING "status"::"InventoryStatus";

-- Message.status: String -> MessageStatus (drop default first since it doesn't cast)
UPDATE "Message" SET "status" = UPPER("status");
ALTER TABLE "Message" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Message" ALTER COLUMN "status" SET DATA TYPE "MessageStatus" USING "status"::"MessageStatus";
ALTER TABLE "Message" ALTER COLUMN "status" SET DEFAULT 'SENT';

-- User: add deletedAt
ALTER TABLE "User" ADD COLUMN     "deletedAt" TIMESTAMP(3);

-- VendorAllocation: Float -> Decimal
ALTER TABLE "VendorAllocation" ALTER COLUMN "allocatedQty" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "unitPrice" SET DATA TYPE DECIMAL(14,2),
ALTER COLUMN "total" SET DATA TYPE DECIMAL(14,2);

-- CreateIndex (composite + deletedAt)
CREATE INDEX "ComponentRequest_departmentId_status_idx" ON "ComponentRequest"("departmentId", "status");
CREATE INDEX "ComponentRequest_backorderIndentId_idx" ON "ComponentRequest"("backorderIndentId");
CREATE INDEX "ComponentRequest_deletedAt_idx" ON "ComponentRequest"("deletedAt");
CREATE INDEX "Indent_departmentId_status_createdAt_idx" ON "Indent"("departmentId", "status", "createdAt" DESC);
CREATE INDEX "Indent_deletedAt_idx" ON "Indent"("deletedAt");
CREATE INDEX "InventoryEvent_inventoryItemId_createdAt_idx" ON "InventoryEvent"("inventoryItemId", "createdAt" DESC);
CREATE INDEX "InventoryItem_deletedAt_idx" ON "InventoryItem"("deletedAt");
CREATE INDEX "Notification_userId_isRead_createdAt_idx" ON "Notification"("userId", "isRead", "createdAt" DESC);
CREATE INDEX "User_deletedAt_idx" ON "User"("deletedAt");

-- AddForeignKey (re-add with onDelete RESTRICT)
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_techApprovedById_fkey" FOREIGN KEY ("techApprovedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_ceoApprovedById_fkey" FOREIGN KEY ("ceoApprovedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

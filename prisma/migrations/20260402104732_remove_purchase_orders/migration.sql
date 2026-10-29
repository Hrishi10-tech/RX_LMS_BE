/*
  Warnings:

  - The values [PO_CREATED] on the enum `IndentStatus` will be removed. If these variants are still used in the database, this will fail.
  - You are about to drop the `PurchaseOrder` table. If the table is not empty, all the data it contains will be lost.
  - You are about to drop the `PurchaseOrderItem` table. If the table is not empty, all the data it contains will be lost.

*/
-- AlterEnum
BEGIN;
CREATE TYPE "IndentStatus_new" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'QUOTATION_IN_PROGRESS', 'AWAITING_PAYMENT', 'PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED');
ALTER TABLE "Indent" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Indent" ALTER COLUMN "status" TYPE "IndentStatus_new" USING ("status"::text::"IndentStatus_new");
ALTER TYPE "IndentStatus" RENAME TO "IndentStatus_old";
ALTER TYPE "IndentStatus_new" RENAME TO "IndentStatus";
DROP TYPE "IndentStatus_old";
ALTER TABLE "Indent" ALTER COLUMN "status" SET DEFAULT 'PENDING';
COMMIT;

-- DropForeignKey
ALTER TABLE "PurchaseOrder" DROP CONSTRAINT "PurchaseOrder_createdById_fkey";

-- DropForeignKey
ALTER TABLE "PurchaseOrder" DROP CONSTRAINT "PurchaseOrder_indentId_fkey";

-- DropForeignKey
ALTER TABLE "PurchaseOrderItem" DROP CONSTRAINT "PurchaseOrderItem_purchaseOrderId_fkey";

-- DropTable
DROP TABLE "PurchaseOrder";

-- DropTable
DROP TABLE "PurchaseOrderItem";

-- DropEnum
DROP TYPE "POStatus";

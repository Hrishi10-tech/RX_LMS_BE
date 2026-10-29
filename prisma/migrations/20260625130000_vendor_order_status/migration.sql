-- Replace the per-vendor payment-only flag with a full lifecycle status.
-- VendorOrder is empty at this point, so dropping/re-adding is safe (no backfill).

-- CreateEnum
CREATE TYPE "VendorOrderStatus" AS ENUM ('AWAITING_PAYMENT', 'PAID', 'ORDERED', 'IN_TRANSIT', 'RECEIVED', 'CANCELLED');

-- DropIndex
DROP INDEX "VendorOrder_paymentStatus_idx";

-- AlterTable
ALTER TABLE "VendorOrder" DROP COLUMN "paymentStatus",
ADD COLUMN     "status" "VendorOrderStatus" NOT NULL DEFAULT 'AWAITING_PAYMENT';

-- DropEnum
DROP TYPE "VendorOrderPaymentStatus";

-- CreateIndex
CREATE INDEX "VendorOrder_status_idx" ON "VendorOrder"("status");

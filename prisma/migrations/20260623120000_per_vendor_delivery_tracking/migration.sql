-- Per-vendor delivery / transit tracking.
-- One indent's items can be split across multiple vendors (VendorAllocation).
-- Each vendor's shipment now arrives, is shelved, and becomes claimable
-- independently of the others. The indent sits in PARTIALLY_RECEIVED until
-- every allocation has landed, then flips to RECEIVED.
--
-- Note: ADD VALUE appends to the enum in the DB (Postgres can't reorder enum
-- values, and ADD VALUE ... BEFORE can't run inside a tx). schema.prisma
-- declares PARTIALLY_RECEIVED before RECEIVED for readability — the ordering
-- difference is cosmetic and has no functional effect.

-- AlterEnum
ALTER TYPE "IndentStatus" ADD VALUE 'PARTIALLY_RECEIVED';

-- AlterTable
ALTER TABLE "VendorAllocation" ADD COLUMN     "actualDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "dispatchStatus" TEXT,
ADD COLUMN     "expectedDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "expectedDeliveryHasTime" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "receivedQty" DECIMAL(14,2);

-- Per-line shipment stage becomes the single source of truth for post-order
-- tracking (replaces the free-text VendorAllocation.dispatchStatus). The
-- workflow tables were emptied during the test-data reset, so dropping the
-- old column loses no data and the new column needs no backfill.

-- CreateEnum
CREATE TYPE "ShipmentStage" AS ENUM ('IN_TRANSIT', 'CUSTOMS', 'REACHED');

-- AlterTable
ALTER TABLE "VendorAllocation" DROP COLUMN "dispatchStatus",
ADD COLUMN     "shipmentStage" "ShipmentStage";

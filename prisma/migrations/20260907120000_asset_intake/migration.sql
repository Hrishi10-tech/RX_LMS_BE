-- Asset intake: the handoff queue between inventory receiving a capital item
-- from a procurement indent and Finance registering it as a fixed asset.
--
-- The frontend for this shipped without a backend — AssetIntakeModal called
-- GET /asset-intakes, GET /asset-intakes/count and
-- POST /asset-intakes/:id/receive, none of which existed, so the whole
-- "Receive from inventory" feature 404'd. This adds the table behind it.
--
-- NOTE: `prisma migrate diff` against the live database also proposes dropping
-- ComponentRequest_labId_idx / User_labId_idx and adding three declared-but-
-- never-created indexes on FixedAsset/InventoryItem. Those are PRE-EXISTING
-- drift unrelated to this change and are deliberately NOT included here —
-- dropping the labId indexes would be a straight regression.

CREATE TYPE "AssetIntakeStatus" AS ENUM ('PENDING', 'RECEIVED');

CREATE TABLE "AssetIntake" (
    "id" TEXT NOT NULL,
    "status" "AssetIntakeStatus" NOT NULL DEFAULT 'PENDING',
    -- Snapshot of the received line so the queue reads correctly even if the
    -- indent line is later edited or removed.
    "name" TEXT NOT NULL,
    "qty" INTEGER NOT NULL,
    "unitValue" DECIMAL(14,2),
    "currency" TEXT,
    "departmentId" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "indentSerialNo" TEXT NOT NULL,
    "indentItemId" TEXT,
    "routedById" TEXT NOT NULL,
    "receivedById" TEXT,
    "receivedAt" TIMESTAMP(3),
    "createdAssetIds" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AssetIntake_pkey" PRIMARY KEY ("id")
);

-- The queue read: PENDING rows oldest-first.
CREATE INDEX "AssetIntake_status_createdAt_idx" ON "AssetIntake"("status", "createdAt");
CREATE INDEX "AssetIntake_indentId_idx" ON "AssetIntake"("indentId");

ALTER TABLE "AssetIntake" ADD CONSTRAINT "AssetIntake_departmentId_fkey"
  FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RESTRICT, not CASCADE: an intake records goods actually received. Deleting an
-- indent is only permitted while PENDING/APPROVED and intakes only exist once
-- an indent is RECEIVED, so this never blocks a legitimate delete — it refuses
-- to let the trail be erased.
ALTER TABLE "AssetIntake" ADD CONSTRAINT "AssetIntake_indentId_fkey"
  FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- SET NULL, mirroring ComponentRequest.sourceIndentItemId. Deliberately not
-- CASCADE: QuotationItem/VendorAllocation's CASCADE on this same column is what
-- made a slip edit able to silently destroy procurement's work.
ALTER TABLE "AssetIntake" ADD CONSTRAINT "AssetIntake_indentItemId_fkey"
  FOREIGN KEY ("indentItemId") REFERENCES "IndentItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "AssetIntake" ADD CONSTRAINT "AssetIntake_routedById_fkey"
  FOREIGN KEY ("routedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "AssetIntake" ADD CONSTRAINT "AssetIntake_receivedById_fkey"
  FOREIGN KEY ("receivedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

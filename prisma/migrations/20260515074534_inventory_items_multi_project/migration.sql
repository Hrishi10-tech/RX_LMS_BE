-- Switch InventoryItem.projectId (single FK) to a many-to-many join table.
-- Existing single-project values are backfilled into the join table before the
-- column is dropped, so no project assignments are lost.

-- 1. Create the join table.
CREATE TABLE "InventoryItemProject" (
    "inventoryItemId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InventoryItemProject_pkey" PRIMARY KEY ("inventoryItemId","projectId")
);
CREATE INDEX "InventoryItemProject_projectId_idx" ON "InventoryItemProject"("projectId");
ALTER TABLE "InventoryItemProject" ADD CONSTRAINT "InventoryItemProject_inventoryItemId_fkey"
  FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InventoryItemProject" ADD CONSTRAINT "InventoryItemProject_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- 2. Backfill: copy every existing (inventoryItem, projectId) pair into the join table.
INSERT INTO "InventoryItemProject" ("inventoryItemId", "projectId")
  SELECT "id", "projectId" FROM "InventoryItem" WHERE "projectId" IS NOT NULL;

-- 3. Drop the legacy single-project FK + column.
ALTER TABLE "InventoryItem" DROP CONSTRAINT "InventoryItem_projectId_fkey";
ALTER TABLE "InventoryItem" DROP COLUMN "projectId";

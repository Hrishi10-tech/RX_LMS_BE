-- AlterTable
ALTER TABLE "IndentItem" ADD COLUMN     "inventoryItemId" TEXT;

-- CreateIndex
CREATE INDEX "IndentItem_inventoryItemId_idx" ON "IndentItem"("inventoryItemId");

-- AddForeignKey
ALTER TABLE "IndentItem" ADD CONSTRAINT "IndentItem_inventoryItemId_fkey" FOREIGN KEY ("inventoryItemId") REFERENCES "InventoryItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

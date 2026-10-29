-- AlterTable
ALTER TABLE "InventoryItem" ADD COLUMN     "containerName" TEXT,
ADD COLUMN     "projectId" TEXT,
ADD COLUMN     "rackAddress" TEXT,
ADD COLUMN     "trayNumber" TEXT;

-- AddForeignKey
ALTER TABLE "InventoryItem" ADD CONSTRAINT "InventoryItem_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

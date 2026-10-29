-- AlterEnum
ALTER TYPE "BomListStatus" ADD VALUE 'COMPLETED';

-- AlterTable
ALTER TABLE "ComponentRequest" ADD COLUMN     "sourceIndentItemId" TEXT;

-- CreateIndex
CREATE INDEX "ComponentRequest_sourceIndentItemId_idx" ON "ComponentRequest"("sourceIndentItemId");

-- AddForeignKey
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_sourceIndentItemId_fkey" FOREIGN KEY ("sourceIndentItemId") REFERENCES "IndentItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;

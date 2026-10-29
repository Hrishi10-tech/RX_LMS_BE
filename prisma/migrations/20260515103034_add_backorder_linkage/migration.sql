-- AlterTable
ALTER TABLE "ComponentRequest" ADD COLUMN     "backorderIndentId" TEXT,
ADD COLUMN     "qtyShortfall" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "isAutoRaised" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_backorderIndentId_fkey" FOREIGN KEY ("backorderIndentId") REFERENCES "Indent"("id") ON DELETE SET NULL ON UPDATE CASCADE;

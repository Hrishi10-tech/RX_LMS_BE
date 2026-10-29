-- AlterTable
ALTER TABLE "VendorOrder" ADD COLUMN     "actualDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "expectedDeliveryDate" TIMESTAMP(3),
ADD COLUMN     "expectedDeliveryHasTime" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "orderedAt" TIMESTAMP(3),
ADD COLUMN     "orderedById" TEXT,
ADD COLUMN     "trackingNotes" TEXT;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_orderedById_fkey" FOREIGN KEY ("orderedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


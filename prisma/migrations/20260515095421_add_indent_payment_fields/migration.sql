-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "paidAt" TIMESTAMP(3),
ADD COLUMN     "paidById" TEXT,
ADD COLUMN     "paymentReceiptPath" TEXT,
ADD COLUMN     "paymentTransactionId" TEXT;

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

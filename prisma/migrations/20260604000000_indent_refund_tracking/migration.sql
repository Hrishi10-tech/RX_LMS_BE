-- CreateEnum
CREATE TYPE "RefundStatus" AS ENUM ('NONE', 'PENDING', 'RECEIVED', 'WRITE_OFF', 'DISPUTED');

-- AlterTable
ALTER TABLE "Indent"
  ADD COLUMN "refundStatus"          "RefundStatus" NOT NULL DEFAULT 'NONE',
  ADD COLUMN "refundExpectedDate"    TIMESTAMP(3),
  ADD COLUMN "refundExpectedAmount"  DECIMAL(14,2),
  ADD COLUMN "refundReceivedDate"    TIMESTAMP(3),
  ADD COLUMN "refundReceivedAmount"  DECIMAL(14,2),
  ADD COLUMN "refundTransactionId"   TEXT,
  ADD COLUMN "refundNotes"           TEXT,
  ADD COLUMN "refundUpdatedById"     TEXT,
  ADD COLUMN "refundUpdatedAt"       TIMESTAMP(3);

-- AddForeignKey
ALTER TABLE "Indent"
  ADD CONSTRAINT "Indent_refundUpdatedById_fkey"
  FOREIGN KEY ("refundUpdatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

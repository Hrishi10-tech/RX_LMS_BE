-- CreateEnum
CREATE TYPE "VendorOrderPaymentStatus" AS ENUM ('PENDING', 'PAID');

-- AlterTable
ALTER TABLE "VendorAllocation" ADD COLUMN     "vendorOrderId" TEXT;

-- CreateTable
CREATE TABLE "VendorOrder" (
    "id" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "quotationId" TEXT,
    "vendorName" TEXT NOT NULL,
    "vendorContact" TEXT,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "paymentMethod" TEXT,
    "paymentMethodNotes" TEXT,
    "paymentHandoffById" TEXT,
    "paymentHandoffAt" TIMESTAMP(3),
    "paymentStatus" "VendorOrderPaymentStatus" NOT NULL DEFAULT 'PENDING',
    "paymentTransactionId" TEXT,
    "paymentReceiptPath" TEXT,
    "paidAt" TIMESTAMP(3),
    "paidById" TEXT,
    "refundStatus" "RefundStatus" NOT NULL DEFAULT 'NONE',
    "refundExpectedDate" TIMESTAMP(3),
    "refundExpectedAmount" DECIMAL(14,2),
    "refundReceivedDate" TIMESTAMP(3),
    "refundReceivedAmount" DECIMAL(14,2),
    "refundTransactionId" TEXT,
    "refundReceiptPath" TEXT,
    "refundNotes" TEXT,
    "refundUpdatedById" TEXT,
    "refundUpdatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorOrder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VendorOrder_indentId_idx" ON "VendorOrder"("indentId");

-- CreateIndex
CREATE INDEX "VendorOrder_paymentStatus_idx" ON "VendorOrder"("paymentStatus");

-- CreateIndex
CREATE INDEX "VendorOrder_refundStatus_idx" ON "VendorOrder"("refundStatus");

-- CreateIndex
CREATE INDEX "VendorAllocation_vendorOrderId_idx" ON "VendorAllocation"("vendorOrderId");

-- AddForeignKey
ALTER TABLE "VendorAllocation" ADD CONSTRAINT "VendorAllocation_vendorOrderId_fkey" FOREIGN KEY ("vendorOrderId") REFERENCES "VendorOrder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_quotationId_fkey" FOREIGN KEY ("quotationId") REFERENCES "Quotation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_paymentHandoffById_fkey" FOREIGN KEY ("paymentHandoffById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VendorOrder" ADD CONSTRAINT "VendorOrder_refundUpdatedById_fkey" FOREIGN KEY ("refundUpdatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


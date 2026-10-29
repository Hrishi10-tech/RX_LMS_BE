-- CreateEnum
CREATE TYPE "CustomsDutyKind" AS ENUM ('INTERNAL', 'INTERNATIONAL');

-- CreateEnum
CREATE TYPE "CustomsDutyStatus" AS ENUM ('PENDING', 'PAID');

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "customsDeliveryOrderChaNotes" TEXT,
ADD COLUMN     "customsDocumentationNotes" TEXT,
ADD COLUMN     "customsDutyAwb" TEXT,
ADD COLUMN     "customsDutyShippingAgent" TEXT,
ADD COLUMN     "customsDutyShippingBill" TEXT,
ADD COLUMN     "customsUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "customsUpdatedById" TEXT;

-- CreateTable
CREATE TABLE "CustomsDutyPayment" (
    "id" TEXT NOT NULL,
    "indentId" TEXT NOT NULL,
    "kind" "CustomsDutyKind" NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "status" "CustomsDutyStatus" NOT NULL DEFAULT 'PENDING',
    "transactionId" TEXT,
    "receiptPath" TEXT,
    "paidById" TEXT,
    "paidAt" TIMESTAMP(3),
    "notes" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CustomsDutyPayment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CustomsDutyPayment_indentId_idx" ON "CustomsDutyPayment"("indentId");

-- CreateIndex
CREATE INDEX "CustomsDutyPayment_status_idx" ON "CustomsDutyPayment"("status");

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_customsUpdatedById_fkey" FOREIGN KEY ("customsUpdatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomsDutyPayment" ADD CONSTRAINT "CustomsDutyPayment_indentId_fkey" FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CustomsDutyPayment" ADD CONSTRAINT "CustomsDutyPayment_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


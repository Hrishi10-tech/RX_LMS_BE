-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('PAID', 'UNPAID');

-- CreateTable
CREATE TABLE "Subscription" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "vendor" TEXT,
    "description" TEXT,
    "amount" DECIMAL(14,2),
    "currency" TEXT NOT NULL DEFAULT 'INR',
    "expiryDate" TIMESTAMP(3) NOT NULL,
    "renewalIntervalDays" INTEGER,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'UNPAID',
    "lastPaidAt" TIMESTAMP(3),
    "lastPaidById" TEXT,
    "lastPaidReference" TEXT,
    "notes" TEXT,
    "url" TEXT,
    "notified14DaysBefore" BOOLEAN NOT NULL DEFAULT false,
    "notified7DaysBefore" BOOLEAN NOT NULL DEFAULT false,
    "lastDayOfExpiryNotifiedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "Subscription_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Subscription_status_expiryDate_idx" ON "Subscription"("status", "expiryDate");

-- CreateIndex
CREATE INDEX "Subscription_deletedAt_idx" ON "Subscription"("deletedAt");

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_lastPaidById_fkey" FOREIGN KEY ("lastPaidById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Subscription" ADD CONSTRAINT "Subscription_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


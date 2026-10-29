-- AlterEnum
ALTER TYPE "DurationUnit" ADD VALUE 'MINUTES';

-- CreateIndex
CREATE INDEX "ComponentRequest_status_dueDate_idx" ON "ComponentRequest"("status", "dueDate");

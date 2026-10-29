-- DropForeignKey
ALTER TABLE "ComponentRequest" DROP CONSTRAINT "ComponentRequest_projectId_fkey";

-- DropForeignKey
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_projectId_fkey";

-- DropForeignKey
ALTER TABLE "User" DROP CONSTRAINT "User_departmentId_fkey";

-- AlterTable
ALTER TABLE "ComponentRequest" ALTER COLUMN "projectId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Indent" ALTER COLUMN "projectId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "ComponentRequest_status_idx" ON "ComponentRequest"("status");

-- CreateIndex
CREATE INDEX "ComponentRequest_inventoryItemId_idx" ON "ComponentRequest"("inventoryItemId");

-- CreateIndex
CREATE INDEX "ComponentRequest_departmentId_idx" ON "ComponentRequest"("departmentId");

-- CreateIndex
CREATE INDEX "ComponentRequest_createdById_idx" ON "ComponentRequest"("createdById");

-- CreateIndex
CREATE INDEX "FixedAsset_custodianId_idx" ON "FixedAsset"("custodianId");

-- CreateIndex
CREATE INDEX "Indent_status_idx" ON "Indent"("status");

-- CreateIndex
CREATE INDEX "Indent_projectId_idx" ON "Indent"("projectId");

-- CreateIndex
CREATE INDEX "Indent_createdById_idx" ON "Indent"("createdById");

-- CreateIndex
CREATE INDEX "Indent_departmentId_idx" ON "Indent"("departmentId");

-- CreateIndex
CREATE INDEX "Message_conversationId_idx" ON "Message"("conversationId");

-- CreateIndex
CREATE INDEX "Notification_userId_idx" ON "Notification"("userId");

-- CreateIndex
CREATE INDEX "Notification_isRead_idx" ON "Notification"("isRead");

-- CreateIndex
CREATE INDEX "User_departmentId_idx" ON "User"("departmentId");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComponentRequest" ADD CONSTRAINT "ComponentRequest_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE SET NULL ON UPDATE CASCADE;

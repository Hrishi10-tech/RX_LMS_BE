-- CreateTable
CREATE TABLE "BomListVersionSnapshot" (
    "id" TEXT NOT NULL,
    "bomListId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "capturedById" TEXT,
    "rows" JSONB NOT NULL,
    "itemCount" INTEGER NOT NULL DEFAULT 0,
    "procurementSubtotal" DECIMAL(14,2),
    "estimatedGrandTotal" DECIMAL(14,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BomListVersionSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "BomListVersionSnapshot_bomListId_idx" ON "BomListVersionSnapshot"("bomListId");

-- CreateIndex
CREATE UNIQUE INDEX "BomListVersionSnapshot_bomListId_version_key" ON "BomListVersionSnapshot"("bomListId", "version");

-- AddForeignKey
ALTER TABLE "BomListVersionSnapshot" ADD CONSTRAINT "BomListVersionSnapshot_bomListId_fkey" FOREIGN KEY ("bomListId") REFERENCES "BomList"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "BomListVersionSnapshot" ADD CONSTRAINT "BomListVersionSnapshot_capturedById_fkey" FOREIGN KEY ("capturedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;


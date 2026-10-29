-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'FINANCE';

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN "techApprovalStatus" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "techApprovedById" TEXT,
ADD COLUMN "techApprovedAt" TIMESTAMP(3),
ADD COLUMN "ceoApprovalStatus" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "ceoApprovedById" TEXT,
ADD COLUMN "ceoApprovedAt" TIMESTAMP(3),
ADD COLUMN "financeApprovalStatus" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN "financeApprovedById" TEXT,
ADD COLUMN "financeApprovedAt" TIMESTAMP(3);

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_techApprovedById_fkey" FOREIGN KEY ("techApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_ceoApprovedById_fkey" FOREIGN KEY ("ceoApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_financeApprovedById_fkey" FOREIGN KEY ("financeApprovedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

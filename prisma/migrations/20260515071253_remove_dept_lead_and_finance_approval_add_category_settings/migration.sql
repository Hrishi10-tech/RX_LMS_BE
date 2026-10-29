/*
  Warnings:

  - You are about to drop the column `financeApprovalStatus` on the `Indent` table. All the data in the column will be lost.
  - You are about to drop the column `financeApprovedAt` on the `Indent` table. All the data in the column will be lost.
  - You are about to drop the column `financeApprovedById` on the `Indent` table. All the data in the column will be lost.
  - You are about to drop the `DepartmentLead` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "DepartmentLead" DROP CONSTRAINT "DepartmentLead_departmentId_fkey";

-- DropForeignKey
ALTER TABLE "DepartmentLead" DROP CONSTRAINT "DepartmentLead_userId_fkey";

-- DropForeignKey
ALTER TABLE "Indent" DROP CONSTRAINT "Indent_financeApprovedById_fkey";

-- AlterTable
ALTER TABLE "Indent" DROP COLUMN "financeApprovalStatus",
DROP COLUMN "financeApprovedAt",
DROP COLUMN "financeApprovedById";

-- AlterTable
ALTER TABLE "IndentItem" ADD COLUMN     "category" "ComponentCategory" NOT NULL DEFAULT 'ELECTRONICS_GENERAL_ACCESSORIES';

-- DropTable
DROP TABLE "DepartmentLead";

-- CreateTable
CREATE TABLE "CategorySetting" (
    "category" "ComponentCategory" NOT NULL,
    "needsApproval" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CategorySetting_pkey" PRIMARY KEY ("category")
);

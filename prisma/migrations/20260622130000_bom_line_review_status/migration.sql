-- CreateEnum
CREATE TYPE "BomLineReviewStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "BomListCustomItem" ADD COLUMN     "reviewNote" TEXT,
ADD COLUMN     "reviewStatus" "BomLineReviewStatus" NOT NULL DEFAULT 'PENDING';

-- AlterTable
ALTER TABLE "BomListItem" ADD COLUMN     "reviewNote" TEXT,
ADD COLUMN     "reviewStatus" "BomLineReviewStatus" NOT NULL DEFAULT 'PENDING';


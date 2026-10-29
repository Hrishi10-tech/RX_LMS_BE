-- AlterTable
ALTER TABLE "ComponentRequest" ADD COLUMN     "rejectionReason" TEXT;

-- AlterTable
ALTER TABLE "Indent" ADD COLUMN     "ceoRejectionReason" TEXT,
ADD COLUMN     "techRejectionReason" TEXT;

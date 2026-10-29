-- Per-line review verdict on indent lines (mirrors BomListItem.reviewStatus).
-- Lets the approver tick a subset of an indent's lines and approve/reject them
-- in the BOM slip; on "approve & advance" the REJECTED lines are dropped and
-- the indent's grandTotal recomputes from the survivors.
-- AlterTable
ALTER TABLE "IndentItem" ADD COLUMN     "reviewNote" TEXT,
ADD COLUMN     "reviewStatus" "BomLineReviewStatus" NOT NULL DEFAULT 'PENDING';

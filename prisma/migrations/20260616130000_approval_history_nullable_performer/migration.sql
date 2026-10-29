-- Allow automated/system audit entries (e.g. the every-minute overdue sweep)
-- to have no human performer. The performedBy FK stays; NULL means "system".
ALTER TABLE "ApprovalHistory" ALTER COLUMN "performedById" DROP NOT NULL;

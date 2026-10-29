-- Payment delegation: Finance hands individual indents to an Associate
-- Finance user, who can then pay only what was handed to them.
--
-- Hand-written for the same reason as the previous migration: `migrate diff`
-- against this database also surfaces pre-existing drift (two labId index
-- drops and three department/status indexes) that belongs to somebody else's
-- pending change. Only the statements below are ours.

ALTER TABLE "Indent"
  ADD COLUMN "paymentAssigneeId"   TEXT,
  ADD COLUMN "paymentAssignedById" TEXT,
  ADD COLUMN "paymentAssignedAt"   TIMESTAMP(3);

-- SET NULL rather than CASCADE on both: deactivating or deleting a user must
-- never delete an indent. An orphaned assignment simply reads as unassigned,
-- and Finance re-assigns it.
ALTER TABLE "Indent"
  ADD CONSTRAINT "Indent_paymentAssigneeId_fkey"
  FOREIGN KEY ("paymentAssigneeId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Indent"
  ADD CONSTRAINT "Indent_paymentAssignedById_fkey"
  FOREIGN KEY ("paymentAssignedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Serves the AF's own queue: "what has been handed to me, still awaiting
-- payment".
CREATE INDEX "Indent_paymentAssigneeId_status_idx" ON "Indent"("paymentAssigneeId", "status");

-- Index the actor columns added this week, matching every other one.
--
-- `Indent` already indexes approvedById, techApprovedById, ceoApprovedById,
-- paidById, customsUpdatedById, refundUpdatedById, paymentAssignedById and
-- paymentHandoffById. The two manager-stage columns and the snapshot audit's
-- performedById were the only actor references on these tables WITHOUT one —
-- an inconsistency introduced by their own migrations, not a deliberate
-- choice.
--
-- The cost today is negligible either way (67 indents). What it buys is the
-- same thing the sibling indexes buy: a User row cannot be deleted while any
-- of these reference it (ON DELETE RESTRICT), and Postgres enforces that by
-- scanning the referencing table on every attempt. Unindexed, that is a
-- sequential scan of Indent per deletion, growing with the table.
--
-- CONCURRENTLY is deliberately NOT used: Prisma runs migrations in a
-- transaction, which forbids it, and these tables are small enough that the
-- brief lock is irrelevant.
CREATE INDEX IF NOT EXISTS "Indent_managerApprovedById_idx"
  ON "Indent"("managerApprovedById");

CREATE INDEX IF NOT EXISTS "Indent_managerApprovalBypassedById_idx"
  ON "Indent"("managerApprovalBypassedById");

CREATE INDEX IF NOT EXISTS "DatabaseSnapshotAudit_performedById_idx"
  ON "DatabaseSnapshotAudit"("performedById");

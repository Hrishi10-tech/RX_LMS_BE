-- Index every single-column foreign key that had none.
--
-- All 38 are actor or audit columns — who edited, who approved, who issued.
-- Two costs, both invisible at this size and both growing:
--
--   1. Any filter or join by actor ("everything Abdur approved") is a
--      sequential scan, because there is nothing to seek on.
--   2. Every UPDATE or DELETE on "User" makes Postgres verify 38 referencing
--      columns to enforce the constraints — one scan each, per row touched.
--
-- Largest tables first: InventoryItem.lastEditedById (520 kB),
-- ApprovalHistory.performedById (216 kB), ComponentRequest.approvedById and
-- .issuedById (96 kB each), IndentStatusLog.changedById (80 kB).
--
-- IF NOT EXISTS throughout so this is safe to re-run and safe on a database
-- where some were added by hand. Plain CREATE INDEX rather than CONCURRENTLY,
-- for the same reason as the trigram migrations: Prisma wraps each migration
-- in a transaction and CONCURRENTLY cannot run inside one. On a large
-- production table, build these by hand with CONCURRENTLY and then
-- `prisma migrate resolve --applied`.
CREATE INDEX IF NOT EXISTS "ApprovalHistory_performedById_idx" ON "ApprovalHistory" ("performedById");
CREATE INDEX IF NOT EXISTS "AssetIntake_departmentId_idx" ON "AssetIntake" ("departmentId");
CREATE INDEX IF NOT EXISTS "AssetIntake_receivedById_idx" ON "AssetIntake" ("receivedById");
CREATE INDEX IF NOT EXISTS "AssetIntake_routedById_idx" ON "AssetIntake" ("routedById");
CREATE INDEX IF NOT EXISTS "BomListAuditEntry_performedById_idx" ON "BomListAuditEntry" ("performedById");
CREATE INDEX IF NOT EXISTS "BomListVersionSnapshot_capturedById_idx" ON "BomListVersionSnapshot" ("capturedById");
CREATE INDEX IF NOT EXISTS "BomList_managerApprovedById_idx" ON "BomList" ("managerApprovedById");
CREATE INDEX IF NOT EXISTS "BomList_rejectedById_idx" ON "BomList" ("rejectedById");
CREATE INDEX IF NOT EXISTS "ComponentRequest_approvedById_idx" ON "ComponentRequest" ("approvedById");
CREATE INDEX IF NOT EXISTS "ComponentRequest_issuedById_idx" ON "ComponentRequest" ("issuedById");
CREATE INDEX IF NOT EXISTS "CustomsDutyPayment_paidById_idx" ON "CustomsDutyPayment" ("paidById");
CREATE INDEX IF NOT EXISTS "DepreciationConfig_changedById_idx" ON "DepreciationConfig" ("changedById");
CREATE INDEX IF NOT EXISTS "DepreciationEntry_postedById_idx" ON "DepreciationEntry" ("postedById");
CREATE INDEX IF NOT EXISTS "ExtensionRequest_approvedById_idx" ON "ExtensionRequest" ("approvedById");
CREATE INDEX IF NOT EXISTS "Feedback_createdById_idx" ON "Feedback" ("createdById");
CREATE INDEX IF NOT EXISTS "FixedAssetApproval_reviewedById_idx" ON "FixedAssetApproval" ("reviewedById");
CREATE INDEX IF NOT EXISTS "FixedAssetMaintenance_performedById_idx" ON "FixedAssetMaintenance" ("performedById");
CREATE INDEX IF NOT EXISTS "FixedAsset_disposedById_idx" ON "FixedAsset" ("disposedById");
CREATE INDEX IF NOT EXISTS "IndentStatusLog_changedById_idx" ON "IndentStatusLog" ("changedById");
CREATE INDEX IF NOT EXISTS "Indent_approvedById_idx" ON "Indent" ("approvedById");
CREATE INDEX IF NOT EXISTS "Indent_ceoApprovedById_idx" ON "Indent" ("ceoApprovedById");
CREATE INDEX IF NOT EXISTS "Indent_customsUpdatedById_idx" ON "Indent" ("customsUpdatedById");
CREATE INDEX IF NOT EXISTS "Indent_paidById_idx" ON "Indent" ("paidById");
CREATE INDEX IF NOT EXISTS "Indent_paymentAssignedById_idx" ON "Indent" ("paymentAssignedById");
CREATE INDEX IF NOT EXISTS "Indent_paymentHandoffById_idx" ON "Indent" ("paymentHandoffById");
CREATE INDEX IF NOT EXISTS "Indent_refundUpdatedById_idx" ON "Indent" ("refundUpdatedById");
CREATE INDEX IF NOT EXISTS "Indent_techApprovedById_idx" ON "Indent" ("techApprovedById");
CREATE INDEX IF NOT EXISTS "InventoryItem_lastEditedById_idx" ON "InventoryItem" ("lastEditedById");
CREATE INDEX IF NOT EXISTS "Message_senderId_idx" ON "Message" ("senderId");
CREATE INDEX IF NOT EXISTS "PaymentReceipt_uploadedById_idx" ON "PaymentReceipt" ("uploadedById");
CREATE INDEX IF NOT EXISTS "Quotation_submittedById_idx" ON "Quotation" ("submittedById");
CREATE INDEX IF NOT EXISTS "Subscription_createdById_idx" ON "Subscription" ("createdById");
CREATE INDEX IF NOT EXISTS "Subscription_lastPaidById_idx" ON "Subscription" ("lastPaidById");
CREATE INDEX IF NOT EXISTS "VendorEditHistory_editedById_idx" ON "VendorEditHistory" ("editedById");
CREATE INDEX IF NOT EXISTS "VendorOrder_orderedById_idx" ON "VendorOrder" ("orderedById");
CREATE INDEX IF NOT EXISTS "VendorOrder_paidById_idx" ON "VendorOrder" ("paidById");
CREATE INDEX IF NOT EXISTS "VendorOrder_paymentHandoffById_idx" ON "VendorOrder" ("paymentHandoffById");
CREATE INDEX IF NOT EXISTS "VendorOrder_refundUpdatedById_idx" ON "VendorOrder" ("refundUpdatedById");

ANALYZE;

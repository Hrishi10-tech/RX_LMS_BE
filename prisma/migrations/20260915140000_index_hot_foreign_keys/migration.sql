-- Index the foreign keys that are actually QUERIED BY.
--
-- Postgres does not index foreign keys automatically, and Prisma only creates
-- the indexes you declare — so every FK here had none. Fifty columns were in
-- that state; these thirteen are the ones something actually filters or joins
-- on, which is the distinction that matters. Indexing all fifty would cost
-- write throughput and disk for columns nothing ever searches.
--
-- Measured on the worst of them, IndentItem.indentId, at a realistic shape
-- (20,000 indents x 3 lines = 60,000 rows):
--
--     without index   50.0 ms   Seq Scan over all 60,066 rows
--     with index       0.6 ms   Bitmap Index Scan, 3 rows per indent
--
-- 83x, and the gap grows linearly with the table, because the scan reads
-- everything regardless of how few rows the page needs. That query runs on
-- every indent list page view and every detail open.
--
-- Plain CREATE INDEX, not CONCURRENTLY: Prisma runs each migration inside a
-- transaction and CONCURRENTLY cannot run there. These take a brief write lock
-- per table, which is why this belongs in a deploy window rather than a busy
-- afternoon. On the tables' current sizes it is milliseconds.

-- Parent -> child loads. Each is fetched by its parent's id on a hot path.
CREATE INDEX IF NOT EXISTS "IndentItem_indentId_idx"                  ON "IndentItem"("indentId");
CREATE INDEX IF NOT EXISTS "QuotationItem_indentItemId_idx"           ON "QuotationItem"("indentItemId");
CREATE INDEX IF NOT EXISTS "VendorAllocation_indentItemId_idx"        ON "VendorAllocation"("indentItemId");
CREATE INDEX IF NOT EXISTS "VendorOrder_quotationId_idx"              ON "VendorOrder"("quotationId");
CREATE INDEX IF NOT EXISTS "ExtensionRequest_componentRequestId_idx"  ON "ExtensionRequest"("componentRequestId");
CREATE INDEX IF NOT EXISTS "AssetIntake_indentItemId_idx"             ON "AssetIntake"("indentItemId");
CREATE INDEX IF NOT EXISTS "InventoryEvent_indentId_idx"              ON "InventoryEvent"("indentId");

-- An exposed API filter: GET /inventory/events?performedById=...
CREATE INDEX IF NOT EXISTS "InventoryEvent_performedById_idx"         ON "InventoryEvent"("performedById");

-- Composite primary keys that cannot serve a lookup on their SECOND column.
-- AdminDepartment's PK is (userId, departmentId), so "who administers this
-- department" scans; ManagerUser's is (managerId, userId), so "who manages
-- this user" scans. Both are asked on permission checks.
CREATE INDEX IF NOT EXISTS "AdminDepartment_departmentId_idx"         ON "AdminDepartment"("departmentId");
CREATE INDEX IF NOT EXISTS "ManagerUser_userId_idx"                   ON "ManagerUser"("userId");

-- Filters the UI actually offers.
CREATE INDEX IF NOT EXISTS "ComponentRequest_projectId_idx"           ON "ComponentRequest"("projectId");
CREATE INDEX IF NOT EXISTS "BomList_projectId_idx"                    ON "BomList"("projectId");

-- The department tree is walked up (stock visibility) and down (manager scope)
-- on scoped requests; both follow parentId.
CREATE INDEX IF NOT EXISTS "Department_parentId_idx"                  ON "Department"("parentId");

-- Create the three department-scope indexes schema.prisma already declares.
--
-- These were added to the models (InventoryItem, FixedAsset) without a
-- migration, so `prisma migrate diff` had been proposing them for a while.
-- They match the shape of the scoped list queries: every one of those tables
-- is read as "this department's rows, newest first" or "this department's rows
-- with status X" — see buildDepartmentScope and the paginated list endpoints.
--
-- IF NOT EXISTS so re-running is a no-op, and so an environment where someone
-- already created them by hand doesn't fail.
--
-- Deliberately NOT dropping "ComponentRequest_labId_idx" or "User_labId_idx",
-- which `migrate diff` also proposed. Those were created on purpose by
-- 20260902120000_user_lab and 20260902130000_request_lab; the models simply
-- never declared them. The schema has been corrected to declare them instead,
-- so the drift is resolved without undoing an applied migration. `labId` is
-- also a SET NULL foreign key, and deleting an AssetLocation has to find every
-- referencing row — without the index that is a sequential scan.

CREATE INDEX IF NOT EXISTS "InventoryItem_departmentId_createdAt_idx"
  ON "InventoryItem"("departmentId", "createdAt");

CREATE INDEX IF NOT EXISTS "InventoryItem_departmentId_status_idx"
  ON "InventoryItem"("departmentId", "status");

CREATE INDEX IF NOT EXISTS "FixedAsset_departmentId_createdAt_idx"
  ON "FixedAsset"("departmentId", "createdAt");

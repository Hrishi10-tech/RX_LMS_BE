-- Per-project location for an allotment.
--
-- The same item allotted to two projects can physically sit in two different
-- places. InventoryItem carries one rack/container/tray, which cannot describe
-- both, so the allotment row gets its own optional set.
--
-- Nullable with no default and no backfill, on purpose: null means "wherever
-- the item says", so every existing allotment keeps resolving to the item's
-- location rather than suddenly reading as having no address. Readers must do
-- `allotment.rackAddress ?? item.rackAddress`, not `?? ''`.
ALTER TABLE "InventoryItemProject"
  ADD COLUMN "rackAddress"   TEXT,
  ADD COLUMN "containerName" TEXT,
  ADD COLUMN "trayNumber"    TEXT;

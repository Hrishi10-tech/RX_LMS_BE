-- Per-project stock allotment: turn the project TAG into a real reservation.
--
-- Inventory needs 10 pens to read as "2 for Gateway, 3 for Watch, 1 for Ultra,
-- 4 unallotted" — and a request for Watch must not be issuable out of
-- Gateway's 2. Until now InventoryItemProject was a bare (item, project) pair
-- whose own schema comment said tags "do not bind stock".
--
-- Non-destructive. The column defaults to 0, so the 20 existing tag rows stay
-- exactly what they were — a tag, with nothing reserved. Their stock therefore
-- shows up as unallotted and waiting to be assigned on the new Allot Items
-- page, which is the correct starting state rather than a silent guess at how
-- somebody meant to split it.
ALTER TABLE "InventoryItemProject"
  ADD COLUMN "allottedQty" DECIMAL(14,2) NOT NULL DEFAULT 0;

-- A reservation can never be negative. This is the one half of the invariant
-- expressible as a single-table CHECK; the other half
-- (SUM(allottedQty) <= InventoryItem.stock) spans two tables, so it lives in
-- InventoryAllocationService, which does every mutation inside a transaction
-- that re-reads stock. A CHECK is still worth having: it makes the floor
-- enforced by storage rather than by remembering to enforce it.
ALTER TABLE "InventoryItemProject"
  ADD CONSTRAINT "InventoryItemProject_allottedQty_nonneg" CHECK ("allottedQty" >= 0);

-- The Allot Items page's "Allotted" tab asks for every link with a non-zero
-- reservation, grouped by item. Without this it scans the whole link table.
CREATE INDEX "InventoryItemProject_inventoryItemId_allottedQty_idx"
  ON "InventoryItemProject" ("inventoryItemId", "allottedQty");

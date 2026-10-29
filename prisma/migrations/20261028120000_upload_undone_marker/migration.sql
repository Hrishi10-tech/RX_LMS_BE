-- "Undo upload" counts as never created (owner, 28 Oct). Rows taken back by an
-- undo are stamped here as well as soft-deleted, so they are never offered as
-- an archived match and never listed under Archived items. Additive and null
-- by default: every existing row reads back unchanged.
ALTER TABLE "InventoryItem" ADD COLUMN "uploadUndoneAt" TIMESTAMP(3);

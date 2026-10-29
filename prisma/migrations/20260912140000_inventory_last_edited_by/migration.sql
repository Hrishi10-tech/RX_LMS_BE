-- When a PERSON last changed an item, as opposed to when anything last
-- happened to it.
--
-- The "Last Edited" column was reading `updatedAt`, which moves on any write
-- to the row — including stock leaving on an issue and coming back on a
-- return. That answers "did anything happen here", when the question the
-- inventory desk is actually asking is "what have people been editing".
--
-- Deliberately NOT backfilled. Nothing stored distinguishes a past hand edit
-- from a past issue, so copying updatedAt across would fill the column with
-- confident-looking values that are mostly wrong. Null reads as "no hand edit
-- recorded", which is true.
ALTER TABLE "InventoryItem"
  ADD COLUMN "lastEditedAt"   TIMESTAMP(3),
  ADD COLUMN "lastEditedById" TEXT;

ALTER TABLE "InventoryItem"
  ADD CONSTRAINT "InventoryItem_lastEditedById_fkey"
  FOREIGN KEY ("lastEditedById") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "InventoryItem_lastEditedAt_idx" ON "InventoryItem"("lastEditedAt");

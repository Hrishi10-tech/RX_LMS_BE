-- HOW stock arrived, and a beginning for every item that already existed.
--
-- `eventType` says what kind of movement happened; it could not say whether a
-- STOCK_IN was one item typed in, a spreadsheet of four hundred, or a delivery
-- against an indent. Worse, two of those three wrote no event at all, so an
-- item's history began somewhere in the middle — 45 of 274 live items had no
-- history whatsoever.

CREATE TYPE "InventoryEventSource" AS ENUM (
  'MANUAL_ADD', 'BULK_UPLOAD', 'PROCUREMENT', 'MERGE', 'RECONSTRUCTED'
);

ALTER TABLE "InventoryEvent" ADD COLUMN "source" "InventoryEventSource";

CREATE INDEX "InventoryEvent_source_idx" ON "InventoryEvent"("source");
CREATE INDEX "InventoryEvent_componentRequestId_idx" ON "InventoryEvent"("componentRequestId");

-- Tag the arrivals we can already identify. A STOCK_IN carrying an indent id
-- is a delivery, by construction — nothing else sets that link.
UPDATE "InventoryEvent"
   SET "source" = 'PROCUREMENT'
 WHERE "eventType" = 'STOCK_IN' AND "indentId" IS NOT NULL;

-- Merges identify themselves by the note the merge path writes.
UPDATE "InventoryEvent"
   SET "source" = 'MERGE'
 WHERE "source" IS NULL AND "notes" LIKE 'Merged %duplicate row(s)%';

-- Give every item that has no arrival on record a reconstructed one, stamped
-- at the moment the row was created and attributed to whoever created it.
--
-- RECONSTRUCTED, never MANUAL_ADD: this is inferred from createdAt, not
-- observed, and a reconstructed row must never be mistaken for a recorded one.
-- The quantity is deliberately 0 with stockAfter at today's stock — we know
-- WHEN the item appeared, not how much arrived that day, and inventing a
-- number would put a fiction into a ledger whose running total people are
-- meant to trust.
INSERT INTO "InventoryEvent"
  ("id", "inventoryItemId", "eventType", "quantityChange", "stockAfter",
   "performedById", "source", "notes", "createdAt")
SELECT gen_random_uuid(),
       i."id",
       'STOCK_IN',
       0,
       i."stock",
       COALESCE(
         (SELECT u."id" FROM "User" u
           WHERE u."role" = 'SUPER_ADMIN' AND u."deletedAt" IS NULL
           ORDER BY u."createdAt" LIMIT 1),
         (SELECT u."id" FROM "User" u WHERE u."deletedAt" IS NULL ORDER BY u."createdAt" LIMIT 1)
       ),
       'RECONSTRUCTED',
       'Item existed before arrivals were recorded. Date taken from when the row was created; the quantity that arrived was never captured.',
       i."createdAt"
  FROM "InventoryItem" i
 WHERE NOT EXISTS (
   SELECT 1 FROM "InventoryEvent" e
    WHERE e."inventoryItemId" = i."id" AND e."eventType" = 'STOCK_IN'
 );

-- Tag the bulk-upload arrivals the first pass missed.
--
-- 20260912090000 inferred PROCUREMENT from the indent link and MERGE from the
-- merge note, but left 796 arrivals untagged that carry the bulk importer's
-- own note verbatim. On screen those rows read "Via: —", which says "we don't
-- know" about arrivals we can identify exactly: that string is written by one
-- code path and nothing else produces it, so this is an exact match, not a
-- guess at provenance.
--
-- Narrow on purpose: STOCK_IN only, source still null, and the literal note.
-- Anything that does not match all three keeps saying "unknown", which is the
-- honest answer where it is the true one.
UPDATE "InventoryEvent"
   SET "source" = 'BULK_UPLOAD'
 WHERE "source" IS NULL
   AND "eventType" = 'STOCK_IN'
   AND "notes" = 'Initial stock via bulk upload';

-- One derived, indexed column for item search.
--
-- Search matched `name` only, so a part number living in a custom column was
-- unfindable — people type part numbers. OR-ing more ILIKE columns into the
-- query multiplies the per-row cost instead; one denormalised column with one
-- trigram index is a single lookup that covers everything.
--
-- It also generalises the double-space fix. `lms_norm_search` inserts a space
-- at digit<->letter boundaries, so "22AWG", "22 AWG" and "22-AWG" all collapse
-- to "22 awg". Note this INSERTS separators rather than stripping them:
-- removing them entirely would let a query match across field boundaries (the
-- tail of a name plus the head of a category), and destroy word boundaries the
-- word-wise AND search depends on.

CREATE OR REPLACE FUNCTION lms_norm_search(t text) RETURNS text AS $fn$
  SELECT nullif(trim(regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(lower(coalesce(t, '')), '([0-9])([a-z])', '\1 \2', 'g'),
             '([a-z])([0-9])', '\1 \2', 'g'),
           '[^a-z0-9]+', ' ', 'g'),
         '\s+', ' ', 'g')), '')
$fn$ LANGUAGE sql IMMUTABLE;

ALTER TABLE "InventoryItem" ADD COLUMN IF NOT EXISTS "searchText" text;

-- Name + category + every custom-column value for the row.
CREATE OR REPLACE FUNCTION lms_item_search_text(p_id text, p_name text, p_category text)
RETURNS text AS $fn$
  SELECT trim(regexp_replace(
           concat_ws(' ',
             lms_norm_search(p_name),
             lms_norm_search(p_category),
             (SELECT string_agg(lms_norm_search(v.value), ' ')
                FROM "CustomColumnValue" v
               WHERE v."inventoryItemId" = p_id)
           ), '\s+', ' ', 'g'))
$fn$ LANGUAGE sql STABLE;

-- MAINTAINED BY TRIGGER, not by application code.
--
-- Custom-column VALUES live in a different table (CustomColumnValue), so
-- "update it on write" would mean remembering every write path in two tables —
-- the form, the importer, the merge path, bulk edits. A column kept correct by
-- remembering is a column that goes stale, and stale search lies silently:
-- the row exists, it matches, and it is not returned.
CREATE OR REPLACE FUNCTION lms_item_search_text_sync() RETURNS trigger AS $fn$
BEGIN
  NEW."searchText" := lms_item_search_text(NEW.id, NEW.name, NEW.category::text);
  RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_item_search_text ON "InventoryItem";
CREATE TRIGGER trg_item_search_text
  BEFORE INSERT OR UPDATE OF name, category ON "InventoryItem"
  FOR EACH ROW EXECUTE FUNCTION lms_item_search_text_sync();

-- A custom value changing has to refresh its PARENT item.
CREATE OR REPLACE FUNCTION lms_custom_value_resync() RETURNS trigger AS $fn$
DECLARE target text;
BEGIN
  target := COALESCE(NEW."inventoryItemId", OLD."inventoryItemId");
  UPDATE "InventoryItem" i
     SET "searchText" = lms_item_search_text(i.id, i.name, i.category::text)
   WHERE i.id = target;
  RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_custom_value_search_text ON "CustomColumnValue";
CREATE TRIGGER trg_custom_value_search_text
  AFTER INSERT OR UPDATE OR DELETE ON "CustomColumnValue"
  FOR EACH ROW EXECUTE FUNCTION lms_custom_value_resync();

-- Backfill everything that existed before the triggers did.
UPDATE "InventoryItem" i
   SET "searchText" = lms_item_search_text(i.id, i.name, i.category::text);

-- Same shape as the name index: partial on live rows, matching the predicate
-- Prisma actually emits. Plain CREATE INDEX for the same reason as before —
-- CONCURRENTLY cannot run inside the transaction Prisma wraps migrations in.
CREATE INDEX "InventoryItem_searchText_trgm_live_idx"
    ON "InventoryItem" USING gin ("searchText" gin_trgm_ops)
 WHERE "deletedAt" IS NULL;

ANALYZE "InventoryItem";

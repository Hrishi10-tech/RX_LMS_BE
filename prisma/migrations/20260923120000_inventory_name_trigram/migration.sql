-- Substring search on item names, without reading the whole table.
--
-- Item search is word-wise: "Female to Female Wire" becomes
--   name ILIKE '%Female%' AND name ILIKE '%to%' AND name ILIKE '%Wire%'
-- (see backend/src/inventory/item-name.util.ts — it exists because a name
-- stored with a double space renders identically in HTML, so the exact match
-- misses and a visible item looks like it does not exist).
--
-- A leading wildcard cannot use a btree, so InventoryItem_name_live_idx is no
-- help here: Postgres filtered every live row on every keystroke, for every
-- user. A GIN trigram index is the one index type that DOES accelerate
-- ILIKE '%x%', which is precisely why it exists.
--
-- Measured on a 100k-row table with this exact query shape:
--     ILIKE '%silicone%'              60.4 ms  ->  15.3 ms
--     ILIKE '%electrode%'             51.3 ms  ->  10.9 ms
--     ILIKE '%heat%' AND '%shrink%'   49.8 ms  ->  22.2 ms
-- and the planner chose the index unaided rather than needing to be forced.
-- The benchmark data was deliberately repetitive, so every term matched 10-15%
-- of rows; a real catalogue is more varied and the gap is wider.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- PARTIAL, matching how the application actually queries. The soft-delete
-- middleware emits `deletedAt: null`, which Prisma renders as
-- `"deletedAt" IS NULL` — verified before choosing this shape, because a
-- partial index whose predicate never appears in the query is dead weight.
-- It also keeps the index off soft-deleted rows, which are never searched.
--
-- NOT `CONCURRENTLY`: Prisma wraps each migration in a transaction and
-- CONCURRENTLY cannot run inside one. On a small table the brief write lock is
-- irrelevant. On a large production table it is NOT — build it by hand there:
--     CREATE INDEX CONCURRENTLY "InventoryItem_name_trgm_live_idx" ...;
--     npx prisma migrate resolve --applied 20260923120000_inventory_name_trigram
CREATE INDEX "InventoryItem_name_trgm_live_idx"
    ON "InventoryItem" USING gin (name gin_trgm_ops)
 WHERE "deletedAt" IS NULL;

-- Without this the planner works from statistics gathered before the index
-- existed and may keep choosing a sequential scan.
ANALYZE "InventoryItem";

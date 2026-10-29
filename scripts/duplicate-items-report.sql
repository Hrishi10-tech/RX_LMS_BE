-- ============================================================================
-- Duplicate inventory items — READ-ONLY REPORT. Safe to run against production.
--
-- Contains SELECT statements only. It changes nothing, locks nothing, and can
-- be run on a live database during working hours.
--
--   psql "$DATABASE_URL" -f duplicate-items-report.sql
--
-- WHY YOU MIGHT NEED THIS
-- Three code paths create inventory items and, until recently, only the Add
-- Item form checked whether the name was already taken:
--
--   * the spreadsheet importer called create() unconditionally, so uploading
--     the same sheet twice produced two of every row;
--   * receiving goods BY NAME (rather than by item id) also created
--     unconditionally, so a delivery booked against a part already on the
--     shelf produced a SECOND row holding that delivery while the original
--     kept its own stock.
--
-- The second one fires during ordinary operations, which is why a production
-- database can accumulate these without anyone uploading anything. Both are
-- fixed going forward; rows created before the fix are still there.
--
-- WHY THIS SCRIPT DOES NOT FIX THEM
-- Merging needs a judgement no script can make. If a part exists three times
-- at 300 each, the true figure may be 900 (three real deliveries) or 300 (the
-- same sheet uploaded three times). Guessing either way corrupts the count.
-- This report gives whoever knows the answer what they need to decide.
-- ============================================================================

\echo ''
\echo '=== 1. SUMMARY ============================================================'

SELECT
  (SELECT count(*) FROM "InventoryItem" WHERE "deletedAt" IS NULL)                AS live_items,
  count(*)                                                                         AS duplicate_groups,
  coalesce(sum(rows_in_group), 0)                                                  AS rows_involved,
  coalesce(sum(rows_in_group), 0) - count(*)                                       AS rows_above_one,
  coalesce(sum(group_stock), 0)                                                    AS stock_in_duplicate_groups
FROM (
  SELECT count(*) AS rows_in_group, sum(stock) AS group_stock
  FROM "InventoryItem"
  WHERE "deletedAt" IS NULL
  GROUP BY lower(btrim(name)), coalesce("departmentId", '-')
  HAVING count(*) > 1
) g;

\echo ''
\echo '=== 2. GROUPS, WORST FIRST ================================================'
\echo '    needs_thought = the rows are NOT interchangeable: they sit in'
\echo '    different places, carry different units, or are linked to projects.'
\echo '    Those may be deliberate. Everything else is very likely a re-import.'

SELECT
  btrim(min(i.name))                                    AS item_name,
  coalesce(min(d.name), '(no department)')              AS department,
  count(*)                                              AS rows,
  sum(i.stock)::numeric                                 AS stock_if_summed,
  max(i.stock)::numeric                                 AS largest_single_row,
  min(i."createdAt")::date                              AS first_seen,
  max(i."createdAt")::date                              AS last_seen,
  CASE WHEN count(DISTINCT coalesce(i."containerName",'')||'|'||coalesce(i."trayNumber",'')||'|'||coalesce(i."rackAddress",'')) > 1
         OR count(DISTINCT coalesce(i.unit,'')) > 1
         OR sum((SELECT count(*) FROM "InventoryItemProject" l WHERE l."inventoryItemId" = i.id)) > 0
       THEN 'needs_thought' ELSE 'likely_reimport' END  AS verdict
FROM "InventoryItem" i
LEFT JOIN "Department" d ON d.id = i."departmentId"
WHERE i."deletedAt" IS NULL
GROUP BY lower(btrim(i.name)), coalesce(i."departmentId", '-')
HAVING count(*) > 1
ORDER BY count(*) DESC, sum(i.stock) DESC
LIMIT 100;

\echo ''
\echo '=== 3. ROW DETAIL FOR THE WORST 15 GROUPS ================================='
\echo '    in_use = rows referenced by a request, an indent line or a stock event.'
\echo '    A row with in_use > 0 cannot simply be deleted: its history points at'
\echo '    it, so a merge has to re-point those references, not drop them.'

WITH worst AS (
  SELECT lower(btrim(name)) AS k, coalesce("departmentId",'-') AS dk
  FROM "InventoryItem" WHERE "deletedAt" IS NULL
  GROUP BY 1,2 HAVING count(*) > 1
  ORDER BY count(*) DESC LIMIT 15
)
SELECT
  btrim(i.name)                                AS item_name,
  i.id,
  i.stock::numeric                             AS stock,
  coalesce(i."totalReceived",0)::numeric       AS lifetime_received,
  coalesce(i."containerName",'-')              AS container,
  coalesce(i."trayNumber",'-')                 AS tray,
  i."createdAt"::timestamp(0)                  AS created,
    (SELECT count(*) FROM "ComponentRequest" r WHERE r."inventoryItemId" = i.id)
  + (SELECT count(*) FROM "InventoryEvent"    e WHERE e."inventoryItemId" = i.id)
  + (SELECT count(*) FROM "IndentItem"        n WHERE n."inventoryItemId" = i.id) AS in_use
FROM "InventoryItem" i
JOIN worst w ON w.k = lower(btrim(i.name)) AND w.dk = coalesce(i."departmentId",'-')
WHERE i."deletedAt" IS NULL
ORDER BY lower(btrim(i.name)), i."createdAt";

\echo ''
\echo '=== 4. IS IT STILL HAPPENING? ============================================='
\echo '    Groups whose newest row appeared in the last 30 days. If this is not'
\echo '    empty on a build that has the fix, something still creates unchecked.'

SELECT
  btrim(min(name)) AS item_name,
  count(*)         AS rows,
  max("createdAt")::date AS newest_row
FROM "InventoryItem"
WHERE "deletedAt" IS NULL
GROUP BY lower(btrim(name)), coalesce("departmentId",'-')
HAVING count(*) > 1 AND max("createdAt") > now() - interval '30 days'
ORDER BY max("createdAt") DESC
LIMIT 25;

\echo ''
\echo '=== end of report ========================================================='

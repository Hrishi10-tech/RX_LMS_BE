-- Create InventoryItem_name_department_live_key on instances that never got it.
--
-- WHY THIS EXISTS WHEN 20260924100000 ALREADY CREATES IT
-- `20260924100000_inventory_unique_name_per_department` creates exactly this
-- index. On a database built by replaying migrations in order it is already
-- there and this file is a no-op.
--
-- Production is not such a database. Measured against the full backup taken
-- 2026-10-20T10:59:04Z:
--
--   * every column added by every migration up to and including
--     20261005090000 is present (User.financePromotedAt,
--     InventoryItemProject.rackAddress, ComponentRequest.qtyFromAllotment),
--     so 20260924100000 is recorded as applied — later migrations could not
--     have run otherwise;
--   * and yet two LIVE rows share a name in one department:
--     'Mechanic C210 Soldering Tip' in Hardware, ids 5541ea69 and b9c0673c,
--     created 24 July and 13 August, byte-identical names, both deletedAt NULL.
--
-- Both cannot be true while the index exists. The index was never built — the
-- migration failed on that duplicate and was marked resolved, or the schema was
-- brought forward with `db push`, which does not know about an index that lives
-- only in raw SQL. Which of the two happened is not recoverable from a backup,
-- and does not change what is needed.
--
-- The consequence is the part that matters: because 20260924100000 is recorded
-- as applied, `prisma migrate deploy` will never retry it. Without this file,
-- production keeps the application-level check in `findItemNameClash` and never
-- gets the constraint underneath it — the exact arrangement the original
-- migration was written to replace, because a check in application code
-- prevents what it is asked about and cannot prevent a path that forgets to ask.
--
-- THIS WILL FAIL THE DEPLOY IF A DUPLICATE IS STILL THERE, deliberately, the
-- same way 20261016120000 does. The container runs `prisma migrate deploy &&
-- node dist/main`, so the app will not start. Resolve the duplicates first:
--   psql "$DATABASE_URL" -f scripts/duplicate-items-report.sql
-- As of the 20 October backup production has exactly one group, both rows at
-- stock 0; 5541ea69 carries no history at all (received 0, issued 0) and
-- b9c0673c does (received 1, issued 1), so soft-deleting 5541ea69 resolves it
-- without a judgement about stock.
--
-- The definition below is character-for-character the one in 20260924100000.
-- If you change one, change both.
DO $$
DECLARE
  dup_groups integer;
  worst      text;
BEGIN
  SELECT count(*), min(k)
    INTO dup_groups, worst
    FROM (
      -- departmentId is aggregated with min() rather than selected directly:
      -- the GROUP BY must stay character-for-character the index's own
      -- expression, and within a group every row shares the same value, so
      -- min() is exact and not a sample.
      SELECT lower(btrim(name)) || '  (department ' ||
             coalesce(min("departmentId"), 'unassigned') || ')' AS k
        FROM "InventoryItem"
       WHERE "deletedAt" IS NULL
       GROUP BY lower(btrim(name)), coalesce("departmentId", '')
      HAVING count(*) > 1
    ) d;

  IF dup_groups > 0 THEN
    RAISE EXCEPTION
      'Cannot create InventoryItem_name_department_live_key: % live duplicate name group(s) exist, e.g. %',
      dup_groups, worst
      USING HINT =
        'List them with scripts/duplicate-items-report.sql, then merge the rows that carry history and soft-delete the empty copies. Re-run the deploy afterwards.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "InventoryItem_name_department_live_key"
    ON "InventoryItem" (lower(btrim(name)), coalesce("departmentId", ''))
 WHERE "deletedAt" IS NULL;

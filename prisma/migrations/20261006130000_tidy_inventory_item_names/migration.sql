-- Tidy inventory item names that no human can see are wrong.
--
-- THE PROBLEM
-- An item stored as "Female to  Female Wire" (two spaces) renders in HTML as
-- "Female to Female Wire", because HTML collapses whitespace. Someone reads the
-- name off the screen, types it with one space, and search finds nothing. The
-- item is right there and the app says it does not exist. It is also why
-- RENAMING appeared to fix it — the new name was never the point, retyping it
-- cleanly was — which made the cause look arbitrary and sent people chasing
-- department and sharing settings instead.
--
-- WHY IT IS A MIGRATION
-- New and edited items are normalised on save, so the code fix covers
-- everything from here on. It does nothing for rows already in the table, and
-- a restore writes rows straight in, bypassing the save path entirely. That
-- backfill lived in scripts/clean-item-names.sql, to be run by hand "once
-- after restoring" — which is the same shape as the legacy projects column:
-- real fix, correct script, and nobody runs it. Production shipped with four
-- unsearchable items.
--
-- WHAT IT CHANGES
-- Leading and trailing whitespace, and runs of whitespace collapsed to one
-- space. Nothing else: spelling, case, punctuation and special characters are
-- somebody's deliberate naming and not this migration's business.

-- COLLISIONS ARE SKIPPED, NOT RESOLVED.
--
-- There is a unique index on (lower(btrim(name)), department) for live rows.
-- btrim handles the ends but not the middle, so "Female to  Female Wire" and
-- "Female to Female Wire" are currently distinct rows that cleaning would make
-- identical — and the UPDATE would fail on the index.
--
-- A failed migration is not a failed migration here: the container runs
-- `prisma migrate deploy && node dist/main`, so it would stop the app from
-- starting at all. Taking production down to fix a double space would be a
-- spectacularly bad trade.
--
-- So rows whose cleaned name would collide with another live row in the same
-- department are left exactly as they are. They stay untidy and searchable by
-- their stored name, which is the status quo, and merging them is a judgement
-- about stock that no string operation should be making on its own. Run
-- scripts/duplicate-items-report.sql to find them.
UPDATE "InventoryItem" AS i
   SET name = regexp_replace(btrim(i.name), '\s+', ' ', 'g')
 WHERE i."deletedAt" IS NULL
   AND i.name <> regexp_replace(btrim(i.name), '\s+', ' ', 'g')
   AND NOT EXISTS (
     SELECT 1
       FROM "InventoryItem" other
      WHERE other.id <> i.id
        AND other."deletedAt" IS NULL
        AND coalesce(other."departmentId", '') = coalesce(i."departmentId", '')
        AND lower(btrim(regexp_replace(other.name, '\s+', ' ', 'g')))
          = lower(btrim(regexp_replace(i.name,     '\s+', ' ', 'g')))
   );

-- searchText is derived from the name, so anything renamed above is now stale.
-- Guarded: an instance whose snapshot predates the searchText function has no
-- such function, and a missing index rebuild must not stop the app booting.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'lms_item_search_text') THEN
    UPDATE "InventoryItem" i
       SET "searchText" = lms_item_search_text(i.id, i.name, i.category::text)
     WHERE i."deletedAt" IS NULL;
  END IF;
END $$;

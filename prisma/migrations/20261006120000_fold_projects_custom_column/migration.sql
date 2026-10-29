-- Fold the legacy "projects" custom column onto the real Project feature.
--
-- WHY THIS IS A MIGRATION AND NOT A SCRIPT
-- The same fold already runs inside restoreFromBackup(), which covers an
-- instance filled from a V1 snapshot. It does NOT cover an instance that was
-- upgraded in place: production was deployed, never restored, so its custom
-- column survived the upgrade and the Component Database showed two columns
-- called PROJECTS — the real one empty, the legacy one holding every tag.
--
-- scripts/migrate-projects-custom-column.sql fixes that, but only if somebody
-- remembers to run it, has psql on the production database, and reads the
-- output. That is not a fix, it is a chore with a deadline. The container
-- already runs `prisma migrate deploy` before it starts, so putting it here
-- means deploying the code IS the fix, on every instance, including ones
-- nobody has thought about yet.
--
-- The restore path keeps its own copy on purpose: a V1 restore AFTER this
-- migration brings the custom column back, and Prisma will not re-run an
-- applied migration. The two are not redundant; they cover different doors.
--
-- SAFE TO RUN ON AN INSTANCE THAT IS ALREADY CLEAN. Everything keys on a
-- column named exactly "projects", and the last statement renames it, so a
-- second pass matches nothing. An instance that never had the column does
-- nothing at all.
--
-- WHAT IT DOES NOT DO
--   * It does not delete the custom column or any of its values. The column is
--     renamed to mark it retired; every value stays readable, so this is
--     reversible by renaming it back. Delete it from the UI once it looks right.
--   * It does not touch existing InventoryItemProject rows. Links made by hand
--     keep their allottedQty exactly as it is.
--   * It allots nothing. Links are created with allottedQty = 0, which is a TAG
--     and not a reservation: the unallotted pool is stock - SUM(allottedQty),
--     so a zero row contributes nothing to it.

-- Each statement stands alone, with its own CTE, rather than sharing a TEMP
-- TABLE between them.
--
-- The first draft used `CREATE TEMP TABLE _tagged ON COMMIT DROP`, lifted from
-- the standalone script where a BEGIN/COMMIT wraps everything. Prisma does run
-- a migration in a transaction, but psql does not when a file is piped to it,
-- and under autocommit the table vanished the moment it was created: the two
-- INSERTs failed, the final UPDATE succeeded anyway, and the column was retired
-- while every tag was still sitting in it. That is the one outcome worse than
-- doing nothing, and it must not depend on who is holding the transaction.

-- Normalise case and runs of whitespace the same way the rest of the app does,
-- so 'BeatX  Charging Case' and 'BeatX Charging Case' are one key. Blank values
-- are skipped — an empty cell is not a project.

-- Create a Project for every tag that does not already have one.
--
-- The standalone script named the single missing project by hand and printed
-- the rest for a human to check. A migration has nobody to ask, and the two
-- ways it can be wrong are not symmetrical: an extra Project row is visible,
-- renameable and mergeable, while a dropped tag is silent and unrecoverable
-- once the column is retired. So nothing is dropped.
--
-- One Project per normalised key, named with the spelling people actually
-- used most. Ordering by the display text alone picked '  gateway  ' over
-- 'Gateway' purely because lowercase sorts first, and the project showed up
-- in the UI miscapitalised forever after.
INSERT INTO "Project" (id, name, "isActive", "createdAt", "updatedAt")
SELECT DISTINCT ON (t.norm) gen_random_uuid(), t.display, true, now(), now()
FROM (
  SELECT lower(btrim(regexp_replace(v.value, '\s+', ' ', 'g'))) AS norm,
         btrim(regexp_replace(v.value, '\s+', ' ', 'g'))        AS display,
         count(*)                                               AS uses
  FROM "CustomColumnValue" v
  JOIN "CustomColumn" c ON c.id = v."customColumnId"
  WHERE lower(btrim(c.name)) = 'projects'
    AND btrim(coalesce(v.value, '')) <> ''
  GROUP BY 1, 2
) t
WHERE NOT EXISTS (
  SELECT 1 FROM "Project" p
   WHERE lower(btrim(regexp_replace(p.name, '\s+', ' ', 'g'))) = t.norm
)
-- A spelling that is not all lower case wins FIRST, then the most-used among
-- those, then alphabetically so the result is deterministic.
--
-- Use count was the first key and that was wrong. A project name is a proper
-- noun; the casing people typed is signal and the count is mostly noise from
-- sloppy entry. With tags 'Gateway', 'gateway' and '  gateway  ', the last two
-- normalise to the same display text, so lower case scored 2 against 1 and the
-- project was created as 'gateway' — exactly the miscapitalisation this
-- ordering exists to prevent, arrived at by a different route. Ordering on
-- case first makes the proper-noun spelling win whenever anyone used one, and
-- use count still decides between several cased spellings ('Gateway' beating
-- 'GATEWAY').
ORDER BY t.norm, (t.display = lower(t.display)), t.uses DESC, t.display;

-- Link every tagged item to its project. ON CONFLICT so an allotment someone
-- already made by hand is never disturbed.
INSERT INTO "InventoryItemProject" ("inventoryItemId", "projectId", "allottedQty", "createdAt")
SELECT DISTINCT t.item_id, p.id, 0, now()
FROM (
  SELECT v."inventoryItemId"                                    AS item_id,
         lower(btrim(regexp_replace(v.value, '\s+', ' ', 'g'))) AS norm
  FROM "CustomColumnValue" v
  JOIN "CustomColumn" c ON c.id = v."customColumnId"
  WHERE lower(btrim(c.name)) = 'projects'
    AND btrim(coalesce(v.value, '')) <> ''
) t
JOIN "Project" p
  ON lower(btrim(regexp_replace(p.name, '\s+', ' ', 'g'))) = t.norm
ON CONFLICT ("inventoryItemId", "projectId") DO NOTHING;

-- Retire the custom column by name only. Nothing is deleted.
--
-- Guarded on the links actually existing: if the INSERT above moved nothing
-- while tags are still present, the column keeps its name and the duplicate
-- column stays on screen — visibly unfinished, which is the right failure.
UPDATE "CustomColumn" c
SET name = 'projects (retired - use the Projects column)'
WHERE lower(btrim(c.name)) = 'projects'
  AND NOT EXISTS (
    SELECT 1
    FROM "CustomColumnValue" v
    JOIN "Project" p
      ON lower(btrim(regexp_replace(p.name, '\s+', ' ', 'g')))
       = lower(btrim(regexp_replace(v.value, '\s+', ' ', 'g')))
    WHERE v."customColumnId" = c.id
      AND btrim(coalesce(v.value, '')) <> ''
      AND NOT EXISTS (
        SELECT 1 FROM "InventoryItemProject" l
         WHERE l."inventoryItemId" = v."inventoryItemId" AND l."projectId" = p.id
      )
  );

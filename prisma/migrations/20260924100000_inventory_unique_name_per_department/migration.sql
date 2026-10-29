-- Make the duplicate impossible, rather than merely detected.
--
-- `findItemNameClash` already defines a duplicate — same trimmed name,
-- case-insensitively, in the same department, among live rows — and both
-- creation paths call it. That comment records how one instance reached 163
-- duplicated names across 961 of 1,126 rows: the rule lived inside one caller,
-- and the importer grew up without it. A check in application code prevents
-- what it is asked about; it cannot prevent a path that forgets to ask.
--
-- This index is deliberately the SAME rule, not a stricter one:
--   lower(btrim(name))  matches `name: { equals: trimmed, mode: 'insensitive' }`
--   coalesce(departmentId,'')  because NULLs do not collide in a unique index,
--     so unassigned (shared) stock would otherwise be free to duplicate —
--     exactly the rows most likely to be re-imported
--   WHERE "deletedAt" IS NULL  because the recycle bin legitimately holds old
--     copies of a name that is now in use again
--
-- A stricter normalisation (stripping punctuation, as lms_norm_search does)
-- was rejected: "Wire-A" and "Wire A" are plausibly two real parts, and an
-- index that refuses to store them is worse than a duplicate.
--
-- PRE-CHECK BEFORE APPLYING THIS TO AN EXISTING DATABASE. It fails if any
-- duplicate already exists, which is the correct behaviour but an unhelpful
-- surprise mid-deploy. scripts/duplicate-items-report.sql lists them:
--   psql "$DATABASE_URL" -f scripts/duplicate-items-report.sql
-- Resolve them first — merge the rows that carry history, soft-delete the
-- empty copies — then apply.
CREATE UNIQUE INDEX "InventoryItem_name_department_live_key"
    ON "InventoryItem" (lower(btrim(name)), coalesce("departmentId", ''))
 WHERE "deletedAt" IS NULL;

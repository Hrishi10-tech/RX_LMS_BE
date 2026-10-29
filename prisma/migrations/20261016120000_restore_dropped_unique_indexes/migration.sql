-- Restore the three unique indexes dropped in May, and add the fourth that was
-- only ever described.
--
-- WHAT HAPPENED
-- `20260525130703_bom_lists_feedback_quotations_backup_config` contains:
--
--     DROP INDEX "ComponentRequest_serialNo_key";
--     DROP INDEX "Indent_serialNo_key";
--     DROP INDEX "User_email_key";
--
-- and nothing recreated them. That migration is auto-generated: `@unique` came
-- off those fields in the Prisma schema so the uniqueness could be narrowed to
-- live rows, Prisma duly emitted the DROPs, and the partial indexes that were
-- meant to replace them were never written. `BomList.serialNo` arrived in the
-- same migration already describing an index that had never existed.
--
-- The comments all stayed. schema.prisma still says uniqueness is "enforced by
-- a partial index on live rows to match the policy used on User.email /
-- Indent.serialNo", users.service.ts says email "is no longer a Prisma @unique
-- field (we use a partial unique index that excludes soft-deleted rows)", and
-- create() catches P2002 to convert a race-condition duplicate into a clean
-- 409 — a catch block that cannot fire, because nothing raises P2002.
--
-- WHAT IT COST, MEASURED
-- Six simultaneous POST /users with one email returned six 201s and created
-- six accounts. Login resolves an address with findFirst, so which of the six
-- a person reaches depends on row order; deactivating "the user" leaves the
-- rest able to sign in.
--
-- Twenty concurrent indent creates, with the advisory lock in generateSerial
-- disabled, all returned 201 and all carried IND-096. The expectation was
-- unique-violation errors. There was nothing to violate: that lock, whose
-- failure is swallowed by a bare `catch {}`, is the only thing standing
-- between this app and duplicate serial numbers.
--
-- WHY PARTIAL, ON LIVE ROWS
-- Because that is the rule the application already believes in, and the
-- smallest change that makes the claims true. Soft-delete is a recycle bin:
-- the address of a deleted account, and the serial of a deleted document,
-- should not block the live table. `20260924100000` set this pattern for
-- InventoryItem; these follow it.
--
-- Note this does NOT license reusing a retired serial. generateSerial takes
-- MAX() over every row including soft-deleted ones, deliberately, "so a
-- retired serial is never handed out twice". The index is the floor, not the
-- policy. (schema.prisma's Indent note claimed the opposite — that soft-deleted
-- indents "don't block the same serial being reused by a fresh raise". The
-- generator has never done that; the note is corrected in this change.)
--
-- Email is keyed on lower(btrim(email)) because that is how a person is
-- identified at sign-in: auth.service matches `mode: 'insensitive'`. The
-- clash check in users.service.create is case-SENSITIVE, so today
-- "Foo@x.com" can be created alongside "foo@x.com" and both answer the same
-- login. Keying the index the way login reads it closes that too; the
-- existing P2002 handler turns the collision into the 409 it always meant to.
--
-- PRE-CHECK BEFORE APPLYING TO AN EXISTING DATABASE. Each statement fails if a
-- duplicate already exists, which stops the container booting — correct, but a
-- poor surprise mid-deploy. Verified clean on the production copy before
-- writing this (0 duplicates on all four, including case variants and
-- soft-deleted rows). To re-check anywhere else:
--
--   SELECT lower(btrim(email)) e, count(*) FROM "User"
--    WHERE "deletedAt" IS NULL GROUP BY 1 HAVING count(*) > 1;
--   SELECT "serialNo", count(*) FROM "Indent"
--    WHERE "deletedAt" IS NULL GROUP BY 1 HAVING count(*) > 1;
--   -- and the same for "ComponentRequest" and "BomList".
--
-- CONCURRENTLY is deliberately not used: Prisma runs a migration inside a
-- transaction, which forbids it, and these tables are small.

CREATE UNIQUE INDEX IF NOT EXISTS "User_email_live_key"
    ON "User" (lower(btrim(email)))
 WHERE "deletedAt" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "Indent_serialNo_live_key"
    ON "Indent" ("serialNo")
 WHERE "deletedAt" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "ComponentRequest_serialNo_live_key"
    ON "ComponentRequest" ("serialNo")
 WHERE "deletedAt" IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "BomList_serialNo_live_key"
    ON "BomList" ("serialNo")
 WHERE "deletedAt" IS NULL;

-- `User` had no index on email AT ALL — not unique, not plain — so every
-- sign-in was a sequential scan of the table. The partial unique above only
-- covers live rows; this keeps the lookup indexed for the admin screens that
-- legitimately read soft-deleted accounts too.
CREATE INDEX IF NOT EXISTS "User_email_idx" ON "User" (lower(btrim(email)));

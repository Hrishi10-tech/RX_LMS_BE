-- The room a component request was raised for.
--
-- Stamped from the requester's own room at creation time and then left
-- alone. That snapshot is the point: the request slip is a historical
-- document, so if the person later moves desks their old slips must keep
-- showing where the stock actually went. Reading through to the user's
-- current room would silently rewrite every past slip.
--
-- (Lab Items does the opposite on purpose — it reads the holder's CURRENT
-- room, because a physical stock-take wants to know where the thing is
-- now, not where it was handed over.)
ALTER TABLE "ComponentRequest" ADD COLUMN IF NOT EXISTS "labId" TEXT;

CREATE INDEX IF NOT EXISTS "ComponentRequest_labId_idx" ON "ComponentRequest"("labId");

-- SET NULL, not CASCADE: deleting a room must never delete request history.
-- The slip simply shows no room for those older rows.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ComponentRequest_labId_fkey') THEN
    ALTER TABLE "ComponentRequest"
      ADD CONSTRAINT "ComponentRequest_labId_fkey"
      FOREIGN KEY ("labId") REFERENCES "AssetLocation"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Backfill existing rows from their requester's room so the column isn't
-- uniformly empty on day one. Only touches rows that have no room yet, and
-- only where the requester actually has one, so it is safe to re-run.
UPDATE "ComponentRequest" cr
   SET "labId" = u."labId"
  FROM "User" u
 WHERE u.id = cr."createdById"
   AND cr."labId" IS NULL
   AND u."labId" IS NOT NULL;

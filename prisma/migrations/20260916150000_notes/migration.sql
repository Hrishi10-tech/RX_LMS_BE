-- A private notepad, asked for by procurement.
--
-- Cascade on the author: a note has no meaning without the person who wrote it,
-- and leaving orphans behind after a user is deleted would be a slow leak of
-- text nobody can reach or account for.
CREATE TABLE IF NOT EXISTS "Note" (
  "id"        TEXT NOT NULL,
  "title"     TEXT,
  "body"      TEXT NOT NULL DEFAULT '',
  "pinned"    BOOLEAN NOT NULL DEFAULT false,
  "authorId"  TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Note_pkey" PRIMARY KEY ("id")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Note_authorId_fkey') THEN
    ALTER TABLE "Note"
      ADD CONSTRAINT "Note_authorId_fkey"
      FOREIGN KEY ("authorId") REFERENCES "User"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Every read is "this author's notes, most recently touched first".
CREATE INDEX IF NOT EXISTS "Note_authorId_updatedAt_idx" ON "Note"("authorId", "updatedAt");

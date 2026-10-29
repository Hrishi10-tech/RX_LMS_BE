-- Record who deleted a server snapshot.
--
-- Snapshots are the only copy of the database that lives outside the database.
-- Deleting one was quiet, irreversible and left no trace: an absent snapshot
-- could equally mean deleted on purpose, deleted by mistake, or never taken,
-- and nothing on the page could tell you which.
--
-- Additive only: a new table and one nullable FK. No existing row is touched
-- and nothing is backfilled — history starts from this deploy, because the
-- deletions before it were genuinely not recorded anywhere and inventing
-- entries for them would be worse than the gap.
CREATE TABLE "DatabaseSnapshotAudit" (
    "id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "sizeBytes" INTEGER,
    "performedById" TEXT,
    "performedByName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DatabaseSnapshotAudit_pkey" PRIMARY KEY ("id")
);

-- The history is read newest-first and nothing else.
CREATE INDEX "DatabaseSnapshotAudit_createdAt_idx"
  ON "DatabaseSnapshotAudit"("createdAt" DESC);

-- ON DELETE SET NULL, not CASCADE: removing a user must not erase the record
-- of what they did. performedByName carries the name onwards.
ALTER TABLE "DatabaseSnapshotAudit"
  ADD CONSTRAINT "DatabaseSnapshotAudit_performedById_fkey"
  FOREIGN KEY ("performedById") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- A room can be "mainly used by" several departments, not one.
--
-- The single departmentId was a leftover from when rooms were mirrored
-- one-per-department. Real rooms don't work that way: a bay is shared by
-- compliance and the UI devs, and tagging it with only one of them makes
-- the list misleading.
CREATE TABLE IF NOT EXISTS "AssetLocationDepartment" (
  "locationId"   TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  CONSTRAINT "AssetLocationDepartment_pkey" PRIMARY KEY ("locationId", "departmentId")
);

CREATE INDEX IF NOT EXISTS "AssetLocationDepartment_departmentId_idx"
  ON "AssetLocationDepartment"("departmentId");

-- CASCADE on both sides: these rows are a tag, nothing more. Removing a room
-- or a department should drop the tag, never block the delete.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AssetLocationDepartment_locationId_fkey') THEN
    ALTER TABLE "AssetLocationDepartment"
      ADD CONSTRAINT "AssetLocationDepartment_locationId_fkey"
      FOREIGN KEY ("locationId") REFERENCES "AssetLocation"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AssetLocationDepartment_departmentId_fkey') THEN
    ALTER TABLE "AssetLocationDepartment"
      ADD CONSTRAINT "AssetLocationDepartment_departmentId_fkey"
      FOREIGN KEY ("departmentId") REFERENCES "Department"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Carry the existing single tags across before the column goes.
INSERT INTO "AssetLocationDepartment" ("locationId", "departmentId")
SELECT id, "departmentId" FROM "AssetLocation" WHERE "departmentId" IS NOT NULL
ON CONFLICT DO NOTHING;

-- One source of truth: drop the old column rather than leaving two places
-- that can disagree. Its index and FK go with it.
ALTER TABLE "AssetLocation" DROP COLUMN IF EXISTS "departmentId";

-- Which physical room a person works in.
--
-- Deliberately separate from "User"."departmentId": one room holds people
-- from several departments (compliance + UI devs share a lab), and one
-- department spreads across rooms (the documentation team sits in three).
-- So the room cannot be derived from the department — it is its own field.
--
-- Nullable: every existing person starts with no room and an admin fills
-- them in over time. It also stays legitimately empty for staff with no
-- fixed desk.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "labId" TEXT;

-- Filtering people (and their issued items) by room is the whole point of
-- the field, so index it.
CREATE INDEX IF NOT EXISTS "User_labId_idx" ON "User"("labId");

-- ON DELETE SET NULL: deleting a room must never delete the people in it.
-- They simply become unassigned, and an admin re-homes them.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'User_labId_fkey'
  ) THEN
    ALTER TABLE "User"
      ADD CONSTRAINT "User_labId_fkey"
      FOREIGN KEY ("labId") REFERENCES "AssetLocation"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

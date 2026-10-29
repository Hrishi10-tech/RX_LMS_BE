-- Does an admin's assignment cover the departments nested under it?
--
-- The Department tree (parentId) was presentation-only: it drew the hierarchy
-- on the Departments page and stopped there. Scoping matched a flat list of
-- ids, so making "3D printing" a child of "Hardware" did NOT put it in the
-- Hardware admin's scope — their requests simply sat unapproved, with no
-- error to explain why.
--
-- Default true, because inheritance is what nesting is expected to mean. The
-- flag exists so an assignment can be pinned to exactly one department when
-- that's genuinely wanted.
ALTER TABLE "AdminDepartment"
  ADD COLUMN IF NOT EXISTS "includeSubDepartments" BOOLEAN NOT NULL DEFAULT true;

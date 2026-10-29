-- Finance, Procurement and Inventory become departments as well as roles
-- (26 Oct). The column marks which department belongs to which role; the
-- rows themselves are created — or an existing same-named department adopted —
-- at start-up by role-home-departments.ts, so a restore of an older backup or
-- a fresh database heals itself the same way.
ALTER TABLE "Department" ADD COLUMN "roleHome" TEXT;
CREATE UNIQUE INDEX "Department_roleHome_key" ON "Department"("roleHome");

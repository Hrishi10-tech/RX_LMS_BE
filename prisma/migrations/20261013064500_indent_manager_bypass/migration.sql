-- An admin may go ahead without the manager, having been warned.
--
-- The manager-first order in a MANAGER_AND_ADMIN department is an
-- expectation, not a wall: the admin is asked to confirm and then recorded as
-- having approved without manager sign-off. A rule nobody can override just
-- gets worked around outside the system, where nothing records it at all.
--
-- Separate columns from `managerApprovalSkipped` on purpose. That one means
-- nobody could have signed (the requester has no manager); this one means
-- somebody could have and the admin proceeded anyway. Only the second is a
-- decision a person might later be asked to account for, so only the second
-- carries a name.
ALTER TABLE "Indent"
  ADD COLUMN "managerApprovalBypassedById" TEXT,
  ADD COLUMN "managerApprovalBypassedAt"   TIMESTAMP(3);

ALTER TABLE "Indent" ADD CONSTRAINT "Indent_managerApprovalBypassedById_fkey"
  FOREIGN KEY ("managerApprovalBypassedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

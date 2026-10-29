-- Per-department indent sign-off chain, plus the manager stage it needs.
--
-- HAND-WRITTEN. `prisma migrate dev` wanted to bundle ~40 unrelated DROP INDEX
-- statements and three ALTER COLUMNs into this file: pre-existing drift between
-- the schema and the live database, nothing to do with this change. Applying
-- that in production would quietly drop indexes the app depends on, so this
-- migration carries ONLY the approval-chain change. The drift is left exactly
-- as it was, to be dealt with on its own terms.

-- CreateEnum
CREATE TYPE "IndentApprovalMode" AS ENUM ('MANAGER_AND_ADMIN', 'MANAGER_OR_ADMIN');

-- AlterTable
-- MANAGER_OR_ADMIN is the default because it reproduces today's behaviour:
-- before this column existed a department Admin's tech approval was the entire
-- gate. Every existing department therefore keeps working unchanged, and only
-- a department someone explicitly switches starts requiring two signatures.
ALTER TABLE "Department" ADD COLUMN "indentApprovalMode" "IndentApprovalMode" NOT NULL DEFAULT 'MANAGER_OR_ADMIN';

-- AlterTable
ALTER TABLE "Indent"
  ADD COLUMN "managerApprovalStatus"  "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
  ADD COLUMN "managerApprovedById"    TEXT,
  ADD COLUMN "managerApprovedAt"      TIMESTAMP(3),
  ADD COLUMN "managerRejectionReason" TEXT,
  ADD COLUMN "managerApprovalSkipped" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "Indent" ADD CONSTRAINT "Indent_managerApprovedById_fkey"
  FOREIGN KEY ("managerApprovedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Indents that already cleared tech approval under the old admin-only rule are
-- settled business: back-fill their manager stage as APPROVED-by-skip so they
-- do not reappear in a manager's queue after the deploy, and so an AND
-- department switched on later does not retroactively block them.
UPDATE "Indent"
   SET "managerApprovalStatus" = 'APPROVED',
       "managerApprovalSkipped" = true
 WHERE "techApprovalStatus" = 'APPROVED';

-- Who promoted this user to FINANCE, and when.
--
-- Finance can promote an Associate to Finance, which hands over the ENTIRE
-- payment queue. Demotion was the mirror of that, so a Finance user could
-- demote a PEER — and the two guards on it (not yourself, not the last active
-- Finance) both protect availability, not ownership. Neither stops this:
--
--   1. Finance creates an Associate login        (same screen)
--   2. Finance promotes it to Finance            (allowed)
--   3. the new Finance demotes the ORIGINAL      (not self, not the last) <-- 
--
-- ...leaving the newcomer as the only Finance user, with nobody above Finance
-- involved at any step. Verified against the running API: HTTP 201.
--
-- These columns narrow demotion to an UNDO. A Finance caller may demote a
-- Finance user only if they promoted that same person, within the last few
-- minutes. Accidents stay self-fixable; a peer who has been Finance for a week
-- can only be demoted by a Super Admin.
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "financePromotedAt"   TIMESTAMP;
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "financePromotedById" TEXT;

-- Existing Finance users have no recorded promotion, so the window is closed
-- for them — which is the safe default: nobody can undo a promotion that this
-- system never saw happen.
CREATE INDEX IF NOT EXISTS "User_financePromotedById_idx" ON "User" ("financePromotedById");

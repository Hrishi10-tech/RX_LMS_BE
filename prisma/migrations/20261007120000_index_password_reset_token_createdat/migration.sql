-- Indexes for the password-reset flood controls.
--
-- forgotPassword now does two reads before it sends: "has this address been
-- emailed within the cooldown window" (userId + createdAt) and "how many reset
-- emails has the whole org sent in the last 24 hours" (createdAt alone).
--
-- The table had indexes on userId and expiresAt only, so the daily count was a
-- sequential scan of every reset token ever issued — on the one endpoint whose
-- entire purpose is to stay cheap while someone floods it. CONCURRENTLY is
-- deliberately NOT used: Prisma runs a migration inside a transaction, which
-- forbids it, and this table is small enough that a brief lock is nothing.
CREATE INDEX IF NOT EXISTS "PasswordResetToken_createdAt_idx"
  ON "PasswordResetToken" ("createdAt");

CREATE INDEX IF NOT EXISTS "PasswordResetToken_userId_createdAt_idx"
  ON "PasswordResetToken" ("userId", "createdAt");

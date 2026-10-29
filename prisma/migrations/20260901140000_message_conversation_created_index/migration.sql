-- The chat read path filters on conversationId and sorts by createdAt desc.
-- With only an index on conversationId, Postgres read every message in the
-- conversation and sorted it to return the newest page — cost that grows with
-- thread length, on every open. The unread-count groupBy uses the same pair.
--
-- CONCURRENTLY is deliberately NOT used: Prisma wraps each migration in a
-- transaction and CREATE INDEX CONCURRENTLY cannot run inside one. Message is
-- small enough here that the brief write lock is fine; on a very large table an
-- operator can build it out-of-band first and this becomes a no-op.
CREATE INDEX IF NOT EXISTS "Message_conversationId_createdAt_idx"
  ON "Message"("conversationId", "createdAt" DESC);

-- The old single-column index is now a strict prefix of the composite, so it
-- only costs write throughput and disk.
DROP INDEX IF EXISTS "Message_conversationId_idx";

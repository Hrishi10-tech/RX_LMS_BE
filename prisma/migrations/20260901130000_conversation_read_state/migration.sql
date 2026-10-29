-- Per-member read marker for chat.
--
-- Until now nothing tracked read state: MessageStatus never advanced past SENT,
-- there was no unread count, and "Mark as read" was a no-op. This one column is
-- what all three need.
--
-- Backfilled to joinedAt (not now()) so existing members don't have their whole
-- backlog silently marked read on deploy — an unread badge appearing is the
-- correct outcome for messages they genuinely have not opened.
ALTER TABLE "ConversationMember" ADD COLUMN IF NOT EXISTS "lastReadAt" TIMESTAMP(3);
UPDATE "ConversationMember" SET "lastReadAt" = "joinedAt" WHERE "lastReadAt" IS NULL;
ALTER TABLE "ConversationMember" ALTER COLUMN "lastReadAt" SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "ConversationMember" ALTER COLUMN "lastReadAt" SET NOT NULL;

CREATE INDEX IF NOT EXISTS "ConversationMember_userId_lastReadAt_idx"
  ON "ConversationMember"("userId", "lastReadAt");

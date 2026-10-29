-- One optional photo per indent LINE.
--
-- Component requests have carried an attachment for a while; indents never
-- could, so procurement sourced from a name and a part number alone. Per line
-- rather than per indent because one indent routinely lists several unrelated
-- parts, and a single photo for the lot would be ambiguous about which item it
-- shows — which defeats the point of attaching it.
--
-- Nullable, no backfill: every existing line simply has no photo, which is
-- true.
ALTER TABLE "IndentItem"
  ADD COLUMN "attachmentPath" TEXT,
  ADD COLUMN "attachmentMime" TEXT;

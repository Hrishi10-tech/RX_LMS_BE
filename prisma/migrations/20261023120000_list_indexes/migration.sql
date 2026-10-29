-- Indexes for the newest-first list pages.
--
-- Every list screen (requests, indents, the inventory audit trail, the indent
-- activity feed) filters by one column and sorts by createdAt DESC, then takes
-- one page. With only single-column indexes Postgres has to read every row that
-- matches the filter and sort them all before it can return the first page, so
-- the cost grows with the table rather than with the page. A composite
-- (filter, createdAt DESC) index lets it walk straight to the newest rows and
-- stop after one page.
--
-- Names match what Prisma generates for the @@index lines added to
-- schema.prisma, so `prisma migrate diff` stays clean. CONCURRENTLY is
-- deliberately NOT used: Prisma runs a migration inside a transaction, which
-- forbids it. These tables are small enough today that the brief write lock
-- while each index builds is not noticeable.

-- Requests: the department view, "my requests", and the status tabs.
CREATE INDEX IF NOT EXISTS "ComponentRequest_departmentId_createdAt_idx"
  ON "ComponentRequest" ("departmentId", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "ComponentRequest_createdById_createdAt_idx"
  ON "ComponentRequest" ("createdById", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "ComponentRequest_status_createdAt_idx"
  ON "ComponentRequest" ("status", "createdAt" DESC);

-- The activity feed on the dashboards reads the newest status changes across
-- all indents; the existing index is on indentId only.
CREATE INDEX IF NOT EXISTS "IndentStatusLog_createdAt_idx"
  ON "IndentStatusLog" ("createdAt" DESC);

-- Indents: "my indents", and the unfiltered newest-first list Finance and the
-- super admin see.
CREATE INDEX IF NOT EXISTS "Indent_createdById_createdAt_idx"
  ON "Indent" ("createdById", "createdAt" DESC);

CREATE INDEX IF NOT EXISTS "Indent_createdAt_idx"
  ON "Indent" ("createdAt" DESC);

-- The inventory audit trail's event-type filter. InventoryEvent is the fastest
-- growing table in the system, so this is the one that matters most.
CREATE INDEX IF NOT EXISTS "InventoryEvent_eventType_createdAt_idx"
  ON "InventoryEvent" ("eventType", "createdAt" DESC);

-- Two index gaps that every page pays for.
--
-- ApprovalHistory: both audit readers (the request Track modal and the indent
-- audit tab) fetch all rows for one entity, newest first, and the table had NO
-- index at all — so each open was a full scan. Fine at a few thousand rows; an
-- audit trail only grows.
CREATE INDEX "ApprovalHistory_entityType_entityId_createdAt_idx"
  ON "ApprovalHistory"("entityType", "entityId", "createdAt" DESC);

-- The three responsible-person join tables are keyed (parentId, userId), so a
-- composite PK cannot serve a lookup BY userId — which is exactly what every
-- `createdByMe` query does (`responsiblePersons: { some: { userId } }`) on My
-- Components, I/P Requests and the personal dashboards.
CREATE INDEX "RequestResponsiblePerson_userId_idx" ON "RequestResponsiblePerson"("userId");
CREATE INDEX "IndentResponsiblePerson_userId_idx"  ON "IndentResponsiblePerson"("userId");
CREATE INDEX "BomListResponsiblePerson_userId_idx" ON "BomListResponsiblePerson"("userId");

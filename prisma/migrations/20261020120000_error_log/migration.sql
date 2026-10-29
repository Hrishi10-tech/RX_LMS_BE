-- Record failures somewhere a person will see them.
--
-- Before this, a production failure reached one place: the container's
-- stdout. The frontend's `logError` wrote to the browser console — the user's
-- own machine — so the only way anyone learned the app was broken was somebody
-- complaining, and the quiet failures never surfaced at all.
--
-- Additive: one new table and one nullable FK. No existing row is touched.
CREATE TABLE "ErrorLog" (
    "id"          TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "source"      TEXT NOT NULL,
    "message"     TEXT NOT NULL,
    "detail"      TEXT,
    "path"        TEXT,
    "status"      INTEGER,
    "userId"      TEXT,
    "userAgent"   TEXT,
    "count"       INTEGER NOT NULL DEFAULT 1,
    "firstSeen"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen"    TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt"  TIMESTAMP(3),

    CONSTRAINT "ErrorLog_pkey" PRIMARY KEY ("id")
);

-- One row per distinct problem. The writer upserts on this and bumps `count`,
-- so a broken page in a render loop is one row that climbs rather than
-- thousands that bury everything else.
CREATE UNIQUE INDEX "ErrorLog_fingerprint_key" ON "ErrorLog"("fingerprint");

-- The list is read newest-first, and filtered by whether anyone has looked.
CREATE INDEX "ErrorLog_lastSeen_idx"   ON "ErrorLog"("lastSeen" DESC);
CREATE INDEX "ErrorLog_resolvedAt_idx" ON "ErrorLog"("resolvedAt");
CREATE INDEX "ErrorLog_userId_idx"     ON "ErrorLog"("userId");

-- SET NULL, not CASCADE: removing a user must not erase the record of a
-- failure they happened to hit.
ALTER TABLE "ErrorLog"
  ADD CONSTRAINT "ErrorLog_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

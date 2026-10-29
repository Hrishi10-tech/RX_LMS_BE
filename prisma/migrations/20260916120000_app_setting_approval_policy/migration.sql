-- The CEO-approval policy moves from code + environment into the database.
--
-- The bar was a compile-time constant (₹20,000) and the on/off switch was an
-- environment variable, so Finance changing the bar meant editing a constant,
-- rebuilding and redeploying. Both now live on one row a Super Admin edits in
-- Settings.
CREATE TABLE IF NOT EXISTS "AppSetting" (
  "id"                   TEXT NOT NULL DEFAULT 'singleton',
  "ceoApprovalRequired"  BOOLEAN NOT NULL DEFAULT false,
  "ceoApprovalThreshold" DECIMAL(14,2) NOT NULL DEFAULT 20000,
  "updatedAt"            TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedById"          TEXT,
  CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("id")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AppSetting_updatedById_fkey') THEN
    ALTER TABLE "AppSetting"
      ADD CONSTRAINT "AppSetting_updatedById_fkey"
      FOREIGN KEY ("updatedById") REFERENCES "User"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "AppSetting_updatedById_idx" ON "AppSetting"("updatedById");

-- Seed the single row with the values this install already behaves by, so the
-- migration changes no behaviour on its own. CEO_APPROVAL_REQUIRED is read once
-- here, at migration time, and ignored from then on — the row is the source of
-- truth afterwards, which is the entire point of the change.
INSERT INTO "AppSetting" ("id", "ceoApprovalRequired", "ceoApprovalThreshold", "updatedAt")
VALUES ('singleton', false, 20000, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

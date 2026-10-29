-- Restore v1 capabilities dropped by the v2 "restructure" refactor.
-- Composed from the original v1 migrations: vendor_gst, vendor_options_eta,
-- vendor_alloc_is_discarded, request_issued_to_name — plus the login
-- password-reset token table.
--
-- EVERY statement is idempotent (IF NOT EXISTS / guarded DO block) on purpose.
-- This migration SQUASHES six migrations that the deployed environment already
-- applied under their original names, so those columns are already present
-- there while this migration is not in its history. Prisma will therefore run
-- it, and a bare ADD COLUMN would abort the whole deploy on
-- `column "gstPercentage" already exists`. Written this way it adds only what
-- is genuinely missing (in practice: PasswordResetToken) and no-ops the rest.
-- On a fresh database the behaviour is identical to before.

-- --- Vendor GST (allocation rate + per-order rate/amount) --------------------
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "gstPercentage" DECIMAL(6,3);

ALTER TABLE "VendorOrder" ADD COLUMN IF NOT EXISTS "gstAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;
ALTER TABLE "VendorOrder" ADD COLUMN IF NOT EXISTS "gstPercentage" DECIMAL(6,3);

-- --- Vendor OPTION vs committed split + quoted ETA --------------------------
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "isAlternative" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "quotedEtaDate" TIMESTAMP(3);
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "quotedEtaHasTime" BOOLEAN NOT NULL DEFAULT false;

-- --- Vendor allocation discard flag -----------------------------------------
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "isDiscarded" BOOLEAN NOT NULL DEFAULT false;

-- --- Component request: who the stock was handed to -------------------------
ALTER TABLE "ComponentRequest" ADD COLUMN IF NOT EXISTS "issuedToName" TEXT;

-- --- Login password-reset tokens (forgot-password flow) ---------------------
CREATE TABLE IF NOT EXISTS "PasswordResetToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PasswordResetToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PasswordResetToken_tokenHash_key" ON "PasswordResetToken"("tokenHash");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_userId_idx" ON "PasswordResetToken"("userId");
CREATE INDEX IF NOT EXISTS "PasswordResetToken_expiresAt_idx" ON "PasswordResetToken"("expiresAt");

-- ADD CONSTRAINT has no IF NOT EXISTS form, so guard it explicitly.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'PasswordResetToken_userId_fkey'
  ) THEN
    ALTER TABLE "PasswordResetToken" ADD CONSTRAINT "PasswordResetToken_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- --- Reversible user deactivation (isActive + deactivatedAt) -----------------
-- isActive=false retires an account (no login, not selectable) but keeps the
-- row + history. Distinct from deletedAt (physical SUPER_ADMIN removal).
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "deactivatedAt" TIMESTAMP(3);
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;

CREATE INDEX IF NOT EXISTS "User_isActive_idx" ON "User"("isActive");

-- Carry any pre-existing soft-deleted users forward as INACTIVE (not hidden),
-- so their attribution reappears on historical records. No-op on a fresh DB.
UPDATE "User"
SET "isActive" = false,
    "deactivatedAt" = "deletedAt",
    "deletedAt" = NULL
WHERE "deletedAt" IS NOT NULL;

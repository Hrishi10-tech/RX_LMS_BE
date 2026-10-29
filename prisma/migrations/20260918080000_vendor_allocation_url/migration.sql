-- The quote screen has always shown a URL box per vendor allocation and rendered
-- it as a clickable arrow, but there was no column behind it: the global
-- validation whitelist rejected the field outright ("property url should not
-- exist"), so procurement could type a vendor link and never save it.
--
-- Nullable, no backfill: existing allocations simply have no link, which is
-- exactly what they had before.
ALTER TABLE "VendorAllocation" ADD COLUMN IF NOT EXISTS "url" TEXT;

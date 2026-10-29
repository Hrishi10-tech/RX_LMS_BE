-- Vendor documents move from a flat list onto the vendor they belong to.
--
-- The standalone "Vendor Forms" page was a single pile of PDFs with no column
-- saying whose they were. Procurement wanted them where they are used: on the
-- vendor's own row in the Vendor Code List.
--
-- Nullable on purpose. Anything uploaded before this migration has no vendor
-- to point at — there is nothing in the old table to infer one from, and
-- guessing by filename would file paperwork against the wrong company. Those
-- rows keep vendorCodeId IS NULL and the Vendor Code List surfaces them so a
-- human can assign them. No row is deleted here.
ALTER TABLE "VendorForm" ADD COLUMN IF NOT EXISTS "vendorCodeId" TEXT;

-- ON DELETE CASCADE: removing a vendor removes its documents. The file blobs
-- on disk are unlinked by the application's own delete path; this only governs
-- the rows.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'VendorForm_vendorCodeId_fkey'
  ) THEN
    ALTER TABLE "VendorForm"
      ADD CONSTRAINT "VendorForm_vendorCodeId_fkey"
      FOREIGN KEY ("vendorCodeId") REFERENCES "VendorCode"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- Every read on the new page is "the documents for this one vendor", so the FK
-- gets an index rather than joining the flag of the whole table.
CREATE INDEX IF NOT EXISTS "VendorForm_vendorCodeId_idx" ON "VendorForm"("vendorCodeId");

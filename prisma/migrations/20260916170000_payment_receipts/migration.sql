-- Payment proof becomes many files instead of one.
--
-- A payment split across two tranches, or a bank confirmation plus the vendor's
-- invoice, had nowhere to put the second file: the receipt was a single path
-- column on the row being paid.
CREATE TABLE IF NOT EXISTS "PaymentReceipt" (
  "id"                 TEXT NOT NULL,
  "indentId"           TEXT NOT NULL,
  "vendorOrderId"      TEXT,
  "filePath"           TEXT NOT NULL,
  "fileName"           TEXT NOT NULL,
  "fileSize"           INTEGER NOT NULL DEFAULT 0,
  "mimeType"           TEXT NOT NULL DEFAULT 'application/octet-stream',
  "uploadedById"       TEXT NOT NULL,
  "createdAt"          TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentReceipt_pkey" PRIMARY KEY ("id")
);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentReceipt_indentId_fkey') THEN
    ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_indentId_fkey"
      FOREIGN KEY ("indentId") REFERENCES "Indent"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentReceipt_vendorOrderId_fkey') THEN
    ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_vendorOrderId_fkey"
      FOREIGN KEY ("vendorOrderId") REFERENCES "VendorOrder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PaymentReceipt_uploadedById_fkey') THEN
    ALTER TABLE "PaymentReceipt" ADD CONSTRAINT "PaymentReceipt_uploadedById_fkey"
      FOREIGN KEY ("uploadedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "PaymentReceipt_indentId_idx" ON "PaymentReceipt"("indentId");
CREATE INDEX IF NOT EXISTS "PaymentReceipt_vendorOrderId_idx" ON "PaymentReceipt"("vendorOrderId");

-- Bring the receipts that already exist into the table, so nothing uploaded
-- before today becomes invisible the moment the UI starts reading from here.
-- The uploader is not recorded on the old columns; paidBy is the closest true
-- answer, and the indent's creator is the fallback so the NOT NULL holds.
INSERT INTO "PaymentReceipt" ("id","indentId","vendorOrderId","filePath","fileName","fileSize","mimeType","uploadedById","createdAt")
SELECT gen_random_uuid(), i."id", NULL, i."paymentReceiptPath",
       regexp_replace(i."paymentReceiptPath", '^.*/', ''),
       0, 'application/octet-stream',
       COALESCE(i."paidById", i."createdById"),
       COALESCE(i."paidAt", CURRENT_TIMESTAMP)
  FROM "Indent" i
 WHERE i."paymentReceiptPath" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "PaymentReceipt" r WHERE r."filePath" = i."paymentReceiptPath");

INSERT INTO "PaymentReceipt" ("id","indentId","vendorOrderId","filePath","fileName","fileSize","mimeType","uploadedById","createdAt")
SELECT gen_random_uuid(), vo."indentId", vo."id", vo."paymentReceiptPath",
       regexp_replace(vo."paymentReceiptPath", '^.*/', ''),
       0, 'application/octet-stream',
       COALESCE(vo."paidById", i."createdById"),
       COALESCE(vo."paidAt", CURRENT_TIMESTAMP)
  FROM "VendorOrder" vo
  JOIN "Indent" i ON i."id" = vo."indentId"
 WHERE vo."paymentReceiptPath" IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "PaymentReceipt" r WHERE r."filePath" = vo."paymentReceiptPath");

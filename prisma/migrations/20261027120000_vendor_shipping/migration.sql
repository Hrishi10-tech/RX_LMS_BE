-- Per-vendor shipping on the quote (owner, 27 Oct). Added after GST, never
-- taxed; both columns are additive and default to "no shipping", so existing
-- quotes and orders read back unchanged.
ALTER TABLE "VendorAllocation" ADD COLUMN "shippingCost" DECIMAL(14,2);
ALTER TABLE "VendorOrder" ADD COLUMN "shippingAmount" DECIMAL(14,2) NOT NULL DEFAULT 0;

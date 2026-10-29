-- Per-line loan window on BomListItem. Different items often have genuinely
-- different loan needs (solder station for 5 days vs. test jig for 3 weeks),
-- so this is per-row rather than list-level. Nullable so existing rows
-- continue to fall back to the parent BomList's durationValue/durationUnit.

ALTER TABLE "BomListItem"
  ADD COLUMN "durationValue" INTEGER,
  ADD COLUMN "durationUnit" "DurationUnit";

-- The condition the holder declares when they start a return.
-- initiateReturn accepted it in its DTO and discarded it; the returns desk
-- had no way to see what the borrower said about the item.
ALTER TABLE "ComponentRequest" ADD COLUMN "returnCondition" TEXT;

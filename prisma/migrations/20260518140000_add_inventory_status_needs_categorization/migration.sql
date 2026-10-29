-- Add NEEDS_CATEGORIZATION variant (used when an indent is received for an item
-- not yet in inventory — the stub row is flagged for manual categorisation).
ALTER TYPE "InventoryStatus" ADD VALUE 'NEEDS_CATEGORIZATION';

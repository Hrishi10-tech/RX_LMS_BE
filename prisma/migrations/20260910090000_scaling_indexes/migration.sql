-- Two indexes that stop list/queue reads degrading as the tables grow.
--
-- Both are PARTIAL indexes. That matters for more than size: a partial index
-- only contains the rows matching its predicate, so soft-deleted inventory
-- never enters the index at all. Reads then cost O(log n) on the LIVE set no
-- matter how much dead history has piled up behind it.

-- 1. Inventory list: WHERE "deletedAt" IS NULL ORDER BY name (the default), and
--    the stock-ascending/descending sorts the page offers.
--
--    Measured before, on 274 live rows out of 1123:
--      Bitmap Heap Scan (all 274 rows) -> top-N heapsort -> Limit   5.6 ms
--    After, same query and data:
--      Index Scan, 20 rows read                                     0.35 ms
--
--    The old plan read and sorted every live row to return a page of 20, so its
--    cost grew with the table on every single page view. The new plan walks the
--    index and stops at 20. That is the difference between a list that stays
--    fast at 50,000 items and one that gets slower every week.
--
--    `name` first because it is the default order; `stock` because the two
--    stock sorts hit exactly the same full-scan-then-sort plan.
CREATE INDEX "InventoryItem_name_live_idx"  ON "InventoryItem" (name)  WHERE "deletedAt" IS NULL;
CREATE INDEX "InventoryItem_stock_live_idx" ON "InventoryItem" (stock) WHERE "deletedAt" IS NULL;

-- 2. RevokedToken.createdAt, so the token-revocation cache can sync
--    incrementally instead of re-reading the whole table.
--
--    AuthService refreshes every 15s and its findMany had no WHERE clause at
--    all, so it read every revoked token four times a minute forever. On this
--    database that had already cost 12,395 sequential scans and 1.83 million
--    rows read. Refresh tokens live 7 days, so the table's size tracks recent
--    logout volume — at a few hundred users it holds tens of thousands of rows
--    and the app would rebuild a Set of all of them, four times a minute, to
--    learn nothing.
--
--    The service now asks only for rows newer than its last sync, which needs
--    this index to be a range scan rather than the same full scan with extra
--    steps.
CREATE INDEX "RevokedToken_createdAt_idx" ON "RevokedToken" ("createdAt");

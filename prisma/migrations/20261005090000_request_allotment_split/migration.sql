-- A request draws on its project's allotment first and the unallotted pool
-- after. Returns have to put each half back where it came from, so the split
-- is recorded per request rather than inferred.
--
-- Nullable with no backfill on purpose: rows issued before this existed have
-- an unknown split, and guessing one would be worse than admitting it. The
-- release path treats null as "none of it came off the tag", which is the
-- conservative answer — stock goes back to the free pool and a human can
-- re-allot it, rather than inflating a reservation nobody asked for.
ALTER TABLE "ComponentRequest" ADD COLUMN "qtyFromAllotment" DECIMAL(14,2);

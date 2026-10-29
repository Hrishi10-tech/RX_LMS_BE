-- Searching "100uf" did not find "100 µF ±20% 6.3V/0805".
--
-- lms_norm_search keeps only [a-z0-9], so the micro sign (µ, U+00B5) and the
-- Greek mu (μ, U+03BC) were dropped outright: "100µF" normalised to "100 f"
-- while the query "100uf" normalised to "100 uf", and the word-wise search
-- never matched. People type "u" for micro, so both signs now become "u"
-- before anything else is stripped.
--
-- Data change: recomputes InventoryItem."searchText" for every row. No index
-- is built on lms_norm_search itself (the unique name index uses lower(btrim)
-- and the search index is on the stored column), so replacing the function
-- needs no reindex; the backfill keeps the trigram index current as it goes.
-- Safe to re-run.

CREATE OR REPLACE FUNCTION lms_norm_search(t text) RETURNS text AS $fn$
  SELECT nullif(trim(regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(translate(lower(coalesce(t, '')), 'µμ', 'uu'), '([0-9])([a-z])', '\1 \2', 'g'),
             '([a-z])([0-9])', '\1 \2', 'g'),
           '[^a-z0-9]+', ' ', 'g'),
         '\s+', ' ', 'g')), '')
$fn$ LANGUAGE sql IMMUTABLE;

UPDATE "InventoryItem" i
   SET "searchText" = lms_item_search_text(i.id, i.name, i.category::text);

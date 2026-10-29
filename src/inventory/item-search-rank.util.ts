/**
 * What "most relevant" means when searching items — in one place, so the
 * table and the picker cannot disagree about it.
 *
 * They did disagree. The Request Component dropdown ranked its results; the
 * Inventory Items table did not. The table matched the derived `searchText`
 * column — which is name + CATEGORY + custom-column values — and then sorted
 * the hits alphabetically by name. So typing "ti" in the table returned
 * "1210 Mah Battery", "9V Battery" and "Eraser" above anything actually called
 * "Ti…", because their categories are ELECTRONIC_AC-TI-VE and
 * STA-TI-ONARY_OFFICE. Every one of those is a legitimate match on the data;
 * the order was the problem, and alphabetical order buried the obvious answers
 * under the incidental ones.
 *
 * The tiers below are the fix, and the first three deliberately stay on `name`
 * alone: "starts with" should mean the NAME starts with it, not that some
 * custom field or the category does. Matching on category is kept — searching
 * "stationary" ought to work — but it ranks last, where an incidental match
 * belongs.
 *
 * Framework-free on purpose: these are plain Prisma `where` fragments, so the
 * rule can be unit-tested directly rather than inferred from query results.
 * NestJS 12 is ESM-only and cannot be `require`d by Jest, so anything that
 * imports it stops being covered.
 */

/** Matches Prisma's QueryMode without importing the client. */
const insensitive = 'insensitive' as const;

export interface SearchTier {
  /** What this tier means, for tests and for anyone reading a query plan. */
  label: 'exact' | 'name-starts-with' | 'word-starts-with' | 'anywhere';
  where: any;
}

/**
 * Relevance tiers, most relevant first.
 *
 * `fallback` is the derived-column matcher (`searchTextWhere`), passed in
 * rather than imported so this module stays free of query-building concerns —
 * and so a caller with no derived column can still rank the first three.
 */
export function searchTiers(term: string, fallback?: any): SearchTier[] {
  const trimmed = term.trim();
  if (!trimmed) return [];
  return [
    { label: 'exact', where: { name: { equals: trimmed, mode: insensitive } } },
    { label: 'name-starts-with', where: { name: { startsWith: trimmed, mode: insensitive } } },
    // A word inside the name starting with the term — "pen" finding
    // "Gel pen (black)". Leading space is what makes it a word boundary
    // rather than any old substring.
    { label: 'word-starts-with', where: { name: { contains: ` ${trimmed}`, mode: insensitive } } },
    // Everything else that legitimately matches, including via category and
    // custom columns. Last on purpose.
    { label: 'anywhere', where: fallback ?? { name: { contains: trimmed, mode: insensitive } } },
  ];
}

/**
 * Flatten per-tier id lists into one ranked list, first occurrence winning.
 *
 * An item matches several tiers at once — anything starting with the term also
 * contains it — so dedup has to keep the FIRST appearance, which is the
 * highest tier it qualified for.
 */
export function mergeRankedIds(tierIdLists: string[][]): string[] {
  const seen = new Set<string>();
  const ranked: string[] = [];
  for (const ids of tierIdLists) {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      ranked.push(id);
    }
  }
  return ranked;
}

/**
 * Should a search be ordered by relevance at all?
 *
 * No when the person has asked for a specific order. Someone who clicks
 * "sort by stock" wants stock order, and silently overriding it with relevance
 * would be a different bug of the same shape as the one this fixes.
 */
export function shouldRankByRelevance(search?: string, orderBy?: string): boolean {
  return Boolean(search?.trim()) && (!orderBy || orderBy === 'name');
}

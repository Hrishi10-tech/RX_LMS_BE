/**
 * Inventory item names: how they are stored, and how they are searched.
 *
 * The bug this exists for is invisible by construction. An item stored as
 * "Female to  Female Wire" — two spaces — renders in HTML as "Female to Female
 * Wire", because HTML collapses whitespace. Someone reads the name off the
 * screen, types it with one space, and the search returns nothing. The item is
 * right there and they are told it does not exist.
 *
 * It is also why RENAMING appeared to fix it: the new name was never the
 * point, retyping it cleanly was. That made the cause look like witchcraft and
 * sent people chasing department settings and sharing flags instead.
 *
 * Two defences, because either alone leaves a hole:
 *   normaliseItemName  — stop new ones being created (trim, collapse runs of
 *                        whitespace). Applies to the form and the importer.
 *   nameSearchWhere    — find the ones already stored, by matching WORDS
 *                        rather than the exact string, so the spacing in the
 *                        data and the spacing in the query stop mattering.
 */

/** Trim, and collapse any run of whitespace to a single space. */
export function normaliseItemName(name: unknown): string {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
}

/**
 * A Prisma `where` fragment that finds an item however its name is spaced.
 *
 * Splits the term on whitespace and requires EVERY word to appear, rather than
 * the phrase exactly. "Female to Female Wire" then matches the stored
 * "Female to  Female Wire", and a user who types two spaces by accident still
 * finds the clean one.
 *
 * Deliberately AND, not OR: OR would turn a two-word search into a flood of
 * rows matching only "wire". Word ORDER is not enforced either, which is a
 * small extra tolerance — "wire female" finds it too, and nobody has ever
 * complained that a search was too forgiving about word order.
 */
export function nameSearchWhere(search: string | undefined): any | undefined {
  const words = (search ?? '').split(/\s+/).map((w) => w.trim()).filter(Boolean);
  if (words.length === 0) return undefined;
  if (words.length === 1) return { name: { contains: words[0], mode: 'insensitive' } };
  return { AND: words.map((w) => ({ name: { contains: w, mode: 'insensitive' } })) };
}

/**
 * The JS mirror of the SQL `lms_norm_search`.
 *
 * MUST stay identical to it. The column is built by a database trigger using
 * the SQL version; if the query normalises differently, the two sides disagree
 * and the search silently misses rows that are sitting right there — the exact
 * failure this whole area keeps producing.
 *
 * Lowercase, insert a space at digit<->letter boundaries, turn every other
 * non-alphanumeric run into a space, collapse, trim. Separators are INSERTED
 * rather than stripped: removing them would let a query match across field
 * boundaries and would destroy the word boundaries the AND search relies on.
 *   "22AWG" / "22 AWG" / "22-AWG"  ->  "22 awg"
 */
export function normaliseSearchText(text: unknown): string {
  return String(text ?? '')
    .toLowerCase()
    // Micro sign and Greek mu read as "u" — people type "uF" for µF. Mirrors
    // the translate() in lms_norm_search (migration 20261022140000).
    .replace(/[µμ]/g, 'u')
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Word-wise AND over the derived `searchText` column, so a part number or a
 * category value is findable, not just the name.
 *
 * Same AND-not-OR reasoning as `nameSearchWhere`: OR would turn a two-word
 * search into a flood of rows matching only the commoner word.
 */
export function searchTextWhere(search: string | undefined): any | undefined {
  const words = normaliseSearchText(search).split(' ').filter(Boolean);
  if (words.length === 0) return undefined;
  if (words.length === 1) return { searchText: { contains: words[0] } };
  return { AND: words.map((w) => ({ searchText: { contains: w } })) };
}

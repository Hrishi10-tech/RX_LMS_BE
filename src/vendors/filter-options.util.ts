/**
 * The distinct, non-blank values of a column, sorted for a dropdown.
 *
 * Exact-match on purpose: the list filter is `where.vendorType = value`, so
 * offering "Distributor" for a row stored as "distributor " would select
 * nothing. Only blank values are dropped.
 */
export function distinctFilterValues(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') seen.add(v);
  }
  return [...seen].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

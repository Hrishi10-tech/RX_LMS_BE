/**
 * Make a typed serial number match the stored one: "req001", "REQ 001" and
 * "req-1" all mean REQ-001, but a plain contains on "REQ-001" found none of
 * them. A term that does not look like a serial is returned unchanged.
 *
 * Stored serials are PREFIX-NNN (IND-001, REQ-014, BOM-003, PO-…), zero-padded
 * to at least three digits by serial-generator.util.
 */
export function normaliseSerialSearch(term: string): string {
  const m = /^\s*([a-z]{2,4})[\s\-_]*0*(\d+)\s*$/i.exec(term);
  if (!m) return term.trim();
  return `${m[1].toUpperCase()}-${m[2].padStart(3, '0')}`;
}

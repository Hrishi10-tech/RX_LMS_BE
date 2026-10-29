const INJECTION_CHARS = ['=', '+', '-', '@', '\t', '\r'];

// A plain number as String(n) writes it: optional minus, digits, optional
// decimals and exponent. Nothing a spreadsheet can evaluate as a formula.
const PLAIN_NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/**
 * Escape one CSV cell, neutralising formula injection (= + - @ and friends)
 * with a leading apostrophe.
 *
 * Numbers are never prefixed. Callers stringify numbers before passing them,
 * so a negative quantity arrives as "-3" — and the injection check used to turn
 * it into the text `'-3`, which a spreadsheet will not sum. A plain numeric
 * string cannot carry a formula, so it is left alone.
 */
export function escapeCsvCell(value: string | number): string {
  if (value == null) return '';
  let str = String(value);
  if (
    str.length > 0 &&
    !PLAIN_NUMBER.test(str) &&
    INJECTION_CHARS.some((ch) => str.startsWith(ch))
  ) {
    str = "'" + str;
  }
  if (str.includes('"')) {
    str = str.replace(/"/g, '""');
  }
  if (str.includes(',') || str.includes('\n') || str.includes('"')) {
    str = `"${str}"`;
  }
  return str;
}

export function escapeCsvRow(values: Array<string | number>): string {
  return values.map(escapeCsvCell).join(',');
}

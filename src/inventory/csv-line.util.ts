/**
 * Reading and writing one line of CSV, to the actual rules (RFC 4180).
 *
 * Both halves of this used to be approximations, and they were approximations
 * in the one place where being close is worthless: the bulk importer, where a
 * mis-split line does not fail, it succeeds with every value one column to the
 * left. Stock lands in the rack-address field, the rack address lands in the
 * tray, and nothing anywhere says so.
 *
 * The parser treated EVERY `"` as a toggle, including one in the middle of an
 * unquoted field. An item called `1/4" jack` — unremarkable in an electronics
 * store — flipped the parser into "inside quotes" for the rest of the line, so
 * every delimiter after it stopped being a delimiter and the remaining columns
 * collapsed into one. It also had no notion of `""`, the escape for a literal
 * quote, so a correctly-written CSV was read wrongly.
 *
 * The writer only quoted cells containing the delimiter, and never escaped a
 * quote it was writing. The Excel path converts the sheet to CSV text and
 * immediately parses it back, so those two defects met each other: a cell with
 * a quote in it was written unescaped and then mis-read.
 *
 * Framework-free and pure so this is testable on its own — the behaviour here
 * is the behaviour of the import, and it deserves to be pinned down directly
 * rather than inferred from the far end of a file upload.
 */

/**
 * Split one CSV line into fields.
 *
 * Every field is trimmed, quoted or not. That is deliberate and unchanged
 * from the parser this replaces: spreadsheets are full of stray padding and
 * every caller here wants the value, not the whitespace. Quoting controls
 * where a field ENDS, not whether its padding survives — widening that
 * meaning while fixing column alignment would be a second, silent change to
 * how imports read.
 */
export function parseCsvLine(line: string, delimiter = ','): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;        // currently inside a quoted section
  let atFieldStart = true;   // nothing but the opening of this field so far

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (quoted) {
      if (ch === '"') {
        // `""` inside a quoted field is one literal quote, not the end.
        if (line[i + 1] === '"') { field += '"'; i++; continue; }
        quoted = false;
        continue;
      }
      field += ch;
      continue;
    }

    if (ch === '"' && atFieldStart) {
      // A quote only opens a quoted section at the START of a field. Anywhere
      // else it is just a character — an inch mark, a size, a nickname — and
      // treating it as syntax is what shifted the columns.
      quoted = true;
      atFieldStart = false;
      continue;
    }

    if (ch === delimiter) {
      out.push(field.trim());
      field = '';
      atFieldStart = true;
      continue;
    }

    field += ch;
    atFieldStart = false;
  }

  out.push(field.trim());
  return out;
}

/**
 * Join fields into one CSV line, quoting and escaping whatever needs it.
 *
 * A cell is quoted when it contains the delimiter, a quote, or a line break;
 * quotes inside are doubled. The round trip `parseCsvLine(toCsvLine(x)) === x`
 * holds for any content, which is the only property the Excel path actually
 * needs from it.
 */
export function toCsvLine(fields: unknown[], delimiter = ','): string {
  return fields
    .map((raw) => {
      const s = raw === null || raw === undefined ? '' : String(raw);
      return /["\r\n]/.test(s) || s.includes(delimiter)
        ? `"${s.replace(/"/g, '""')}"`
        : s;
    })
    .join(delimiter);
}

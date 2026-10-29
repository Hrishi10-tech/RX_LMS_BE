import { parseCsvLine, toCsvLine } from './csv-line.util';

/**
 * The failure mode these guard against does not throw and does not log. The
 * import succeeds, and every value after the bad cell sits one column to the
 * left — stock in the rack field, rack in the tray. So the cases below are
 * mostly "a realistic cell that used to break the line".
 */
describe('parseCsvLine', () => {
  it('splits a plain line', () => {
    expect(parseCsvLine('Resistor,100,NOS,H2')).toEqual(['Resistor', '100', 'NOS', 'H2']);
  });

  // The one that shifted real columns. An inch mark is an ordinary thing to
  // find in an electronics catalogue, and it used to swallow every delimiter
  // after it.
  it('treats a quote INSIDE a field as a character, not syntax', () => {
    expect(parseCsvLine('1/4" jack,25,PCS,A1')).toEqual(['1/4" jack', '25', 'PCS', 'A1']);
  });

  it('keeps the columns aligned when several fields contain quotes', () => {
    const row = parseCsvLine('3" display,10,PCS,2" rail,B2');
    expect(row).toHaveLength(5);
    expect(row[1]).toBe('10');
    expect(row[4]).toBe('B2');
  });

  it('honours a quoted field containing the delimiter', () => {
    expect(parseCsvLine('"BAT54J,115",50,NOS')).toEqual(['BAT54J,115', '50', 'NOS']);
  });

  it('reads "" inside a quoted field as one literal quote', () => {
    expect(parseCsvLine('"a ""quoted"" name",7')).toEqual(['a "quoted" name', '7']);
  });

  it('handles an empty trailing field rather than dropping it', () => {
    expect(parseCsvLine('Name,100,')).toEqual(['Name', '100', '']);
  });

  it('handles empty fields in the middle', () => {
    expect(parseCsvLine('Name,,NOS,')).toEqual(['Name', '', 'NOS', '']);
  });

  it('supports other delimiters', () => {
    expect(parseCsvLine('Name;100;NOS', ';')).toEqual(['Name', '100', 'NOS']);
    expect(parseCsvLine('Name\t100\tNOS', '\t')).toEqual(['Name', '100', 'NOS']);
  });

  // Padding is trimmed whether or not the field was quoted — same as the
  // parser this replaces. Quoting decides where a field ends, not whether its
  // spaces survive; changing that too would be a second, silent change to how
  // every existing sheet imports.
  it('trims padding, quoted or not', () => {
    expect(parseCsvLine('  Name  ,  100  ')).toEqual(['Name', '100']);
    expect(parseCsvLine('"  Name  ",100')).toEqual(['Name', '100']);
  });
});

describe('toCsvLine', () => {
  it('leaves ordinary cells alone', () => {
    expect(toCsvLine(['Resistor', 100, 'NOS'])).toBe('Resistor,100,NOS');
  });

  it('quotes a cell containing the delimiter', () => {
    expect(toCsvLine(['BAT54J,115', 50])).toBe('"BAT54J,115",50');
  });

  it('quotes AND escapes a cell containing a quote', () => {
    expect(toCsvLine(['1/4" jack', 25])).toBe('"1/4"" jack",25');
  });

  it('renders null and undefined as empty, not as the words', () => {
    expect(toCsvLine(['Name', null, undefined, 0])).toBe('Name,,,0');
  });
});

describe('round trip', () => {
  // This is the property the Excel import depends on: the sheet is converted
  // to CSV text and parsed straight back, so anything the writer cannot
  // express the parser will mis-read.
  const cases: string[][] = [
    ['Resistor', '100', 'NOS', 'H2'],
    ['1/4" jack', '25', 'PCS', 'A1'],
    ['BAT54J,115', '50', 'NOS', ''],
    ['a "quoted" name', '', 'NOS', 'B3'],
    ['trailing space ', '1', 'NOS', 'C1'],
    ['semi;colon', '2', 'NOS', 'D4'],
  ];
  it.each(cases)('survives %s', (...fields: string[]) => {
    const parsed = parseCsvLine(toCsvLine(fields));
    // The writer can quote to preserve padding, and the reader trims only what
    // was not quoted — so compare against the trimmed intent.
    expect(parsed).toEqual(fields.map((f) => f.trim()));
  });

  it('keeps the column COUNT stable, which is what shifting broke', () => {
    for (const fields of cases) {
      expect(parseCsvLine(toCsvLine(fields))).toHaveLength(fields.length);
    }
  });
});

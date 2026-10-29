import { escapeCsvCell, escapeCsvRow } from './csv-escape.util';

describe('escapeCsvCell', () => {
  it('neutralises text that a spreadsheet would run as a formula', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('+cmd')).toBe("'+cmd");
    expect(escapeCsvCell('-2+3')).toBe("'-2+3");
  });

  // The inventory audit's "Qty Change" column: a stock-out of 3 was written
  // as the text '-3, which Excel will not sum.
  it('never prefixes a number, negative or not', () => {
    expect(escapeCsvCell(String(-3))).toBe('-3');
    expect(escapeCsvCell(-3)).toBe('-3');
    expect(escapeCsvCell('-12.50')).toBe('-12.50');
    expect(escapeCsvCell(String(-1e-7))).toBe('-1e-7');
    expect(escapeCsvCell('42')).toBe('42');
  });

  it('quotes cells with commas, quotes or newlines', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('joins a row', () => {
    expect(escapeCsvRow(['x', -1, '=y'])).toBe("x,-1,'=y");
  });
});

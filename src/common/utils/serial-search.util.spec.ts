import { normaliseSerialSearch } from './serial-search.util';

describe('normaliseSerialSearch', () => {
  it.each([
    ['req001', 'REQ-001'], ['REQ 001', 'REQ-001'], ['req-1', 'REQ-001'], ['IND-014', 'IND-014'], ['ind1234', 'IND-1234'],
  ])('%s → %s', (input, out) => expect(normaliseSerialSearch(input)).toBe(out));

  it('leaves ordinary words alone', () => {
    expect(normaliseSerialSearch('resistor')).toBe('resistor');
    expect(normaliseSerialSearch('0.1uf 25v')).toBe('0.1uf 25v');
  });
});

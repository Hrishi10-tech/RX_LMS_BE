import { normaliseSearchText } from './item-name.util';

describe('normaliseSearchText', () => {
  it('reads the micro sign and Greek mu as "u", so "uF" finds "µF"', () => {
    expect(normaliseSearchText('100 µF ±20% 6.3V/0805')).toBe(normaliseSearchText('100uf 20 6.3v 0805'));
    expect(normaliseSearchText('4.7μF')).toBe('4 7 uf');
    expect(normaliseSearchText('100uF')).toBe('100 uf');
  });

  it('still splits digits from letters and drops punctuation', () => {
    expect(normaliseSearchText('WD-40')).toBe('wd 40');
    expect(normaliseSearchText('22AWG')).toBe('22 awg');
  });
});

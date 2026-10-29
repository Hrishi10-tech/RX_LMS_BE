import { distinctFilterValues } from './filter-options.util';

describe('distinctFilterValues', () => {
  it('dedupes, drops blanks and sorts case-insensitively', () => {
    expect(distinctFilterValues(['Pune', null, 'bangalore', '', 'Pune', '  ', undefined, 'Agra']))
      .toEqual(['Agra', 'bangalore', 'Pune']);
  });

  it('keeps values exactly as stored, since the filter matches them exactly', () => {
    expect(distinctFilterValues(['Distributor', 'distributor'])).toEqual(['Distributor', 'distributor']);
  });
});

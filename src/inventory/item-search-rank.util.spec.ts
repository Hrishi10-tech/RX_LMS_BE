import { mergeRankedIds, searchTiers, shouldRankByRelevance } from './item-search-rank.util';

/**
 * The reported case: typing "ti" in the Inventory Items table returned
 * "1210 Mah Battery", "9V Battery" and "Eraser" at the top. All three are real
 * matches — their categories are ELECTRONIC_AC-TI-VE and
 * STA-TI-ONARY_OFFICE — but an item actually called "Tissue Roll" belongs
 * above them, and alphabetical order put it on page three.
 */
describe('searchTiers', () => {
  it('ranks an exact name match first', () => {
    expect(searchTiers('ti')[0].label).toBe('exact');
  });

  it('puts names STARTING with the term above everything but an exact hit', () => {
    expect(searchTiers('ti').map((t) => t.label)).toEqual([
      'exact', 'name-starts-with', 'word-starts-with', 'anywhere',
    ]);
  });

  // The first three tiers must look at the name and nothing else. If any of
  // them reached the derived column, an item would rank as "starts with"
  // because its CATEGORY starts with the term — which is the bug.
  it('keeps the top three tiers on the name alone', () => {
    const tiers = searchTiers('ti', { searchText: { contains: 'ti' } });
    for (const t of tiers.slice(0, 3)) {
      expect(JSON.stringify(t.where)).toContain('name');
      expect(JSON.stringify(t.where)).not.toContain('searchText');
    }
  });

  it('uses the derived column only for the last, catch-all tier', () => {
    const fallback = { searchText: { contains: 'ti' } };
    expect(searchTiers('ti', fallback)[3].where).toBe(fallback);
  });

  it('matches a word inside the name by its start, not any substring', () => {
    // " pen" rather than "pen", so "Gel pen (black)" matches and
    // "Happening" does not.
    expect(searchTiers('pen')[2].where).toEqual({
      name: { contains: ' pen', mode: 'insensitive' },
    });
  });

  it('is case-insensitive on every name tier', () => {
    for (const t of searchTiers('ti').slice(0, 3)) {
      expect(JSON.stringify(t.where)).toContain('insensitive');
    }
  });

  it('trims the term, so a stray space does not change the ranking', () => {
    expect(searchTiers('  ti  ')[1].where).toEqual({
      name: { startsWith: 'ti', mode: 'insensitive' },
    });
  });

  it('returns nothing to rank for an empty search', () => {
    expect(searchTiers('')).toEqual([]);
    expect(searchTiers('   ')).toEqual([]);
  });

  it('falls back to a plain name match when no derived matcher is given', () => {
    expect(searchTiers('ti')[3].where).toEqual({
      name: { contains: 'ti', mode: 'insensitive' },
    });
  });
});

describe('mergeRankedIds', () => {
  // An item starting with the term also contains it, so it appears in several
  // tiers. It has to keep the position of the BEST tier it reached.
  it('keeps the first (highest-ranked) appearance of each id', () => {
    expect(mergeRankedIds([
      ['tissue'],
      ['tissue', 'tie'],
      ['tie', 'eraser', 'battery'],
    ])).toEqual(['tissue', 'tie', 'eraser', 'battery']);
  });

  it('preserves order within a tier', () => {
    expect(mergeRankedIds([['b', 'a', 'c']])).toEqual(['b', 'a', 'c']);
  });

  it('handles empty tiers and an empty input', () => {
    expect(mergeRankedIds([[], ['a'], []])).toEqual(['a']);
    expect(mergeRankedIds([])).toEqual([]);
  });
});

describe('shouldRankByRelevance', () => {
  it('ranks when searching with no explicit sort', () => {
    expect(shouldRankByRelevance('ti')).toBe(true);
    expect(shouldRankByRelevance('ti', 'name')).toBe(true);
  });

  // Overriding a sort the person chose would be the same bug wearing a
  // different hat.
  it('leaves an explicitly chosen sort alone', () => {
    for (const order of ['stockAsc', 'stockDesc', 'recent', 'oldest']) {
      expect(shouldRankByRelevance('ti', order)).toBe(false);
    }
  });

  it('does not rank when there is nothing to rank by', () => {
    expect(shouldRankByRelevance('')).toBe(false);
    expect(shouldRankByRelevance('   ')).toBe(false);
    expect(shouldRankByRelevance(undefined)).toBe(false);
  });
});

import { isExactMemberMatch } from './communication.service';

/**
 * DIRECT-conversation dedup guard.
 *
 * createConversation looks up an existing DIRECT with
 *   AND: allMembers.map(id => ({ members: { some: { userId: id } } }))
 * which only proves both target users are *among* the members — not that they are
 * the *only* members. Without a count guard a lookup for {A,B} can match an
 * {A,B,C} conversation (a GROUP mis-typed as DIRECT, or stale over-membered data)
 * and hand back the wrong thread. isExactMemberMatch is the guard: a match counts
 * only when membership size equals the deduped expected set. Pure + exported so the
 * contract can be pinned without a database.
 */
describe('isExactMemberMatch (DIRECT dedup guard)', () => {
  const member = (userId: string) => ({ userId });

  it('matches a genuine 1:1 — exactly the two expected members', () => {
    const existing = { members: [member('A'), member('B')] };
    expect(isExactMemberMatch(existing, 2)).toBe(true);
  });

  it('rejects a superset — both users present plus a third (the bug)', () => {
    const existing = { members: [member('A'), member('B'), member('C')] };
    // The loose AND/some filter would have returned this; the guard must not.
    expect(isExactMemberMatch(existing, 2)).toBe(false);
  });

  it('rejects a partial — fewer members than expected', () => {
    const existing = { members: [member('A')] };
    expect(isExactMemberMatch(existing, 2)).toBe(false);
  });

  it('treats null / undefined (no row found) as no-match', () => {
    expect(isExactMemberMatch(null, 2)).toBe(false);
    expect(isExactMemberMatch(undefined, 2)).toBe(false);
  });

  it('honours the deduped expected count rather than a hardcoded 2', () => {
    // allMembers is Set-deduped, so a self-addressed DIRECT collapses to one member;
    // the guard follows allMembers.length, it does not assume 2.
    expect(isExactMemberMatch({ members: [member('A')] }, 1)).toBe(true);
    expect(isExactMemberMatch({ members: [member('A'), member('B')] }, 1)).toBe(false);
  });

  it('narrows the type so the matched conversation is non-null at the call site', () => {
    const existing: { members: { userId: string }[] } | null = {
      members: [member('A'), member('B')],
    };
    if (isExactMemberMatch(existing, 2)) {
      // Compile-time proof the guard narrows away null (mirrors `return existing`).
      expect(existing.members).toHaveLength(2);
    } else {
      throw new Error('expected an exact match');
    }
  });
});

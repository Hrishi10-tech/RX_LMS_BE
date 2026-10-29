import { escalationDue, pickOfferees, OPEN_STATUSES } from './takeover.util';

describe('take-over of a deactivated person\'s work', () => {
  it('offers to responsible persons first, then managers, then admins — never the owner', () => {
    expect(pickOfferees('x', [['r1', 'x'], ['m1'], ['a1']])).toEqual(['r1']);
    expect(pickOfferees('x', [['x'], ['m1', 'm2'], ['a1']])).toEqual(['m1', 'm2']);
    expect(pickOfferees('x', [[], [], ['a1', 'a1']])).toEqual(['a1']);
    expect(pickOfferees('x', [[], [], []])).toEqual([]);
  });

  it('tells Procurement / Inventory only after the offer has waited 2 days', () => {
    const now = new Date('2026-10-28T10:00:00Z');
    expect(escalationDue(new Date('2026-10-26T10:00:00Z'), now)).toBe(true);
    expect(escalationDue(new Date('2026-10-27T10:00:00Z'), now)).toBe(false);
    expect(escalationDue(null, now)).toBe(false);
  });

  it('a received, cancelled or rejected indent needs no owner; a loan still out does', () => {
    for (const s of ['RECEIVED', 'CANCELLED', 'REJECTED']) expect(OPEN_STATUSES.INDENT).not.toContain(s);
    expect(OPEN_STATUSES.REQUEST).toContain('IN_USE');
    expect(OPEN_STATUSES.REQUEST).not.toContain('RETURNED');
  });
});

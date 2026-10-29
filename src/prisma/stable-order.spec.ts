import { withStableOrder } from './stable-order';

describe('withStableOrder', () => {
  it('appends id to a paged query sorted by a non-unique column', () => {
    expect(withStableOrder('ComponentRequest', { take: 200, skip: 200, orderBy: { createdAt: 'desc' } }).orderBy)
      .toEqual([{ createdAt: 'desc' }, { id: 'asc' }]);
    expect(withStableOrder('Indent', { take: 10, orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }] }).orderBy)
      .toEqual([{ priority: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }]);
  });

  it('leaves alone what is already total, unpaged or unsorted', () => {
    const sortedById = { take: 10, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] };
    expect(withStableOrder('Indent', sortedById)).toBe(sortedById);
    const unpaged = { orderBy: { createdAt: 'desc' } };
    expect(withStableOrder('Indent', unpaged)).toBe(unpaged);
    const unsorted = { take: 10 };
    expect(withStableOrder('Indent', unsorted)).toBe(unsorted);
  });

  it('skips models without a single id column', () => {
    const args = { take: 10, orderBy: { managerId: 'asc' } };
    expect(withStableOrder('ManagerUser', args)).toBe(args);
  });
});

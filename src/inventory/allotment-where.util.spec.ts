import { buildAllottedLinkWhere, BLANK_LOCATION } from './allotment-where.util';

describe('buildAllottedLinkWhere', () => {
  const scope = { deletedAt: null, AND: [{ OR: [{ departmentId: { in: ['d1'] } }, { isShared: true }] }] };

  it('keeps the caller\'s item scope and lists only non-zero reservations by default', () => {
    expect(buildAllottedLinkWhere({ itemWhere: scope })).toEqual({
      allottedQty: { gt: 0 },
      inventoryItem: scope,
    });
  });

  it('filters on the allotment\'s own location columns, ANDed together', () => {
    const where = buildAllottedLinkWhere({ itemWhere: scope, location: { rack: 'H2', tray: '12' } });
    expect(where.inventoryItem).toBe(scope);
    expect(where.AND).toEqual([{ rackAddress: 'H2' }, { trayNumber: '12' }]);
  });

  it('matches null or empty for the blank choice', () => {
    const where = buildAllottedLinkWhere({ itemWhere: scope, location: { container: BLANK_LOCATION } });
    expect(where.AND).toEqual([{ OR: [{ containerName: null }, { containerName: '' }] }]);
  });

  it('applies the quantity band and project, and ignores empty location values', () => {
    const where = buildAllottedLinkWhere({
      itemWhere: scope, band: { min: 11, max: 100 }, projectId: 'p1', location: { rack: '', container: undefined },
    });
    expect(where.allottedQty).toEqual({ gte: 11, lte: 100 });
    expect(where.projectId).toBe('p1');
    expect(where.AND).toBeUndefined();
  });
});

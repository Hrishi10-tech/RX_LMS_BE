import { buildInventoryEventWhere } from './inventory-event-where.util';

describe('buildInventoryEventWhere — column filters', () => {
  it('adds nothing when no column filter is set', () => {
    expect(buildInventoryEventWhere({})).toEqual({});
  });

  it('matches the item, request serial, requester and notes exactly, under AND', () => {
    const where = buildInventoryEventWhere({
      itemName: 'WD-40', requestSerial: 'REQ-0042', requestedById: 'u1', notes: 'Shelf recount',
    });
    expect(where.AND).toEqual([
      { inventoryItem: { name: 'WD-40' } },
      { componentRequest: { serialNo: 'REQ-0042' } },
      { componentRequest: { createdById: 'u1' } },
      { notes: 'Shelf recount' },
    ]);
  });

  it('keeps the search OR intact alongside an item pick', () => {
    const where = buildInventoryEventWhere({ itemName: 'WD-40', search: 'teja' });
    expect(where.AND).toEqual([{ inventoryItem: { name: 'WD-40' } }]);
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR.length).toBeGreaterThan(0);
  });
});

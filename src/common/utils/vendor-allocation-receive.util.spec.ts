import { planVendorReceipt, deriveReceiveStatus } from './vendor-allocation-receive.util';

const A = (id: string, item: string, allocated: number, received = 0) => ({ id, indentItemId: item, allocatedQty: allocated, receivedQty: received });

describe('planVendorReceipt', () => {
  it('a short delivery records what came and leaves the line open for the rest', () => {
    const { updates, errors } = planVendorReceipt([A('a1', 'L1', 10)], [{ indentItemId: 'L1', qty: 7 }]);
    expect(errors).toEqual([]);
    expect(updates).toEqual([{ id: 'a1', receivedQty: 7, complete: false }]);
  });

  it('the rest arriving later completes it', () => {
    const { updates } = planVendorReceipt([A('a1', 'L1', 10, 7)], [{ indentItemId: 'L1', qty: 3 }]);
    expect(updates).toEqual([{ id: 'a1', receivedQty: 10, complete: true }]);
  });

  it('lines sent as 0 or left out are not touched', () => {
    const { updates } = planVendorReceipt(
      [A('a1', 'L1', 4), A('a2', 'L2', 5), A('a3', 'L3', 6)],
      [{ indentItemId: 'L1', qty: 4 }, { indentItemId: 'L2', qty: 0 }],
    );
    expect(updates).toEqual([{ id: 'a1', receivedQty: 4, complete: true }]);
  });

  it('refuses receiving more than is still to come', () => {
    const { errors, updates } = planVendorReceipt([A('a1', 'L1', 10, 8)], [{ indentItemId: 'L1', qty: 5, name: 'Resistor' }]);
    expect(updates).toEqual([]);
    expect(errors[0]).toContain('only 2');
  });

  it('a line split over two allocations fills them in order', () => {
    const { updates } = planVendorReceipt([A('a1', 'L1', 3), A('a2', 'L1', 4)], [{ indentItemId: 'L1', qty: 5 }]);
    expect(updates).toEqual([{ id: 'a1', receivedQty: 3, complete: true }, { id: 'a2', receivedQty: 2, complete: false }]);
  });

  it('a payload with no line ids keeps the old meaning: everything arrived', () => {
    const { updates } = planVendorReceipt([A('a1', 'L1', 3)], [{ qty: 3 }]);
    expect(updates).toEqual([{ id: 'a1', receivedQty: 3, complete: true }]);
  });
});

describe('deriveReceiveStatus', () => {
  it('stays partial while any allocation is open', () => {
    expect(deriveReceiveStatus([{ actualDeliveryDate: new Date() }, { actualDeliveryDate: null }])).toBe('PARTIALLY_RECEIVED');
  });
});

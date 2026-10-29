import { rollupWithVendorGst } from './thresholds';
import { planVendorOrderResync } from '../../indents/vendor-order-resync.util';
import { requoteAllocationCopy } from '../../quotations/requote-copy.util';

describe('rollupWithVendorGst — shipping (27 Oct)', () => {
  it('adds each vendor\'s shipping once, after GST, untaxed', () => {
    const r = rollupWithVendorGst([
      // Two lines from one vendor: 18% GST, ₹150 shipping on both rows.
      { vendorName: 'Robu', total: 1000, currency: 'INR', gstPercentage: 18, shippingCost: 150 },
      { vendorName: 'Robu', total: 500, currency: 'INR', gstPercentage: 18, shippingCost: 150 },
      // Another vendor, no shipping.
      { vendorName: 'Amazon', total: 200, currency: 'INR', gstPercentage: 0 },
    ]);
    const robu = r.groups.find((g) => g.vendorName === 'Robu')!;
    expect(robu).toMatchObject({ subtotal: 1500, gstAmount: 270, shippingAmount: 150, total: 1920 });
    expect(r).toMatchObject({ subtotal: 1700, gstTotal: 270, shippingTotal: 150, grandTotal: 2120 });
  });

  it('leaves totals unchanged when nobody has shipping', () => {
    const r = rollupWithVendorGst([{ vendorName: 'A', total: 100, currency: 'INR', gstPercentage: 18 }]);
    expect(r).toMatchObject({ grandTotal: 118, gstTotal: 18, shippingTotal: 0 });
  });
});

describe('full re-send — every order of a vendor (review, 28 Oct)', () => {
  it('retires EVERY paid order of the vendor, not just one', () => {
    // Order A paid line 1 + ₹150 shipping; order B paid line 2 — two partial sends.
    const A = { id: 'A', status: 'PAID', amount: 1330, shippingAmount: 150 };
    const B = { id: 'B', status: 'PAID', amount: 590, shippingAmount: 0 };
    const plan = planVendorOrderResync([A, B]);
    expect(plan.retire.map((o) => o.id)).toEqual(['A', 'B']);
    expect(plan.reuse).toBeNull();
    expect(plan.drop).toEqual([]);
  });

  it('charges line 1 and the shipping once: refunds cover both old orders, the new order carries them once', () => {
    const A = { id: 'A', status: 'PAID', amount: 1330, shippingAmount: 150 };
    const B = { id: 'B', status: 'PAID', amount: 590, shippingAmount: 0 };
    const plan = planVendorOrderResync([A, B]);
    // The re-quoted vendor total: L1 1000 + L2 500, 18% GST, ₹150 shipping.
    const fresh = rollupWithVendorGst([
      { vendorName: 'X', total: 1000, gstPercentage: 18, shippingCost: 150 },
      { vendorName: 'X', total: 500, gstPercentage: 18, shippingCost: 150 },
    ]).groups[0];
    // Nothing of the vendor stays live, so the fresh order is the only charge.
    const stillLive = [A, B].filter((o) => !plan.retire.includes(o) && !plan.drop.includes(o));
    expect(stillLive).toEqual([]);
    expect(fresh).toMatchObject({ subtotal: 1500, gstAmount: 270, shippingAmount: 150, total: 1920 });
    // Everything the old orders took is on a refund.
    expect(plan.retire.reduce((s, o) => s + o.amount, 0)).toBe(1920);
  });

  it('reuses ONE unpaid order, drops the other unpaid ones, retires the paid ones', () => {
    const plan = planVendorOrderResync([
      { id: 'paid', status: 'ORDERED' },
      { id: 'u1', status: 'AWAITING_PAYMENT' },
      { id: 'u2', status: 'AWAITING_PAYMENT' },
    ]);
    expect(plan.reuse?.id).toBe('u1');
    expect(plan.drop.map((o) => o.id)).toEqual(['u2']);
    expect(plan.retire.map((o) => o.id)).toEqual(['paid']);
  });

  it('leaves cancelled orders alone — no second refund for money that may never have moved', () => {
    const plan = planVendorOrderResync([
      { id: 'old', status: 'CANCELLED' },
      { id: 'u1', status: 'AWAITING_PAYMENT' },
    ]);
    expect(plan.retire).toEqual([]);
    expect(plan.drop).toEqual([]);
    expect(plan.reuse?.id).toBe('u1');
  });
});

describe('re-quote copy keeps options as options (review, 28 Oct)', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 'a1', indentId: 'i1', quotationId: 'q1', vendorOrderId: 'vo1', indentItemId: 'it1',
    vendorName: 'Robu', vendorContact: null, url: 'https://robu.in/x', allocatedQty: 2, unitPrice: 500, total: 1000,
    gstPercentage: 18, shippingCost: 150, currency: 'INR', unit: 'NOS', notes: 'n',
    isAlternative: false, isDiscarded: false, quotedEtaDate: new Date('2026-11-01'), quotedEtaHasTime: false,
    shipmentStage: 'IN_TRANSIT', expectedDeliveryDate: new Date(), expectedDeliveryHasTime: true,
    actualDeliveryDate: new Date(), receivedQty: 2, createdAt: new Date(),
    ...over,
  }) as any;

  it('carries isAlternative / isDiscarded, so an option never becomes a committed row', () => {
    expect(requoteAllocationCopy(row({ isAlternative: true }), 'q2')).toMatchObject({ isAlternative: true, isDiscarded: false });
    expect(requoteAllocationCopy(row({ isAlternative: true, isDiscarded: true }), 'q2')).toMatchObject({ isAlternative: true, isDiscarded: true });
  });

  it('carries the money and comparison fields, and none of the order or delivery state', () => {
    const c = requoteAllocationCopy(row({}), 'q2') as any;
    expect(c).toMatchObject({ quotationId: 'q2', gstPercentage: 18, shippingCost: 150, url: 'https://robu.in/x', quotedEtaHasTime: false });
    expect(c.quotedEtaDate).toEqual(new Date('2026-11-01'));
    for (const k of ['id', 'vendorOrderId', 'shipmentStage', 'expectedDeliveryDate', 'actualDeliveryDate', 'receivedQty']) {
      expect(c).not.toHaveProperty(k);
    }
  });

  it('an option on the re-quote stays out of the committed total', () => {
    const copies = [
      requoteAllocationCopy(row({ vendorName: 'Robu', total: 1000, shippingCost: 150 }), 'q2'),
      requoteAllocationCopy(row({ vendorName: 'Alt', total: 900, shippingCost: 400, isAlternative: true }), 'q2'),
    ];
    const committed = copies.filter((c) => !c.isAlternative).map((c) => ({
      vendorName: c.vendorName, total: c.total as number, gstPercentage: c.gstPercentage as number, shippingCost: c.shippingCost as number,
    }));
    expect(rollupWithVendorGst(committed)).toMatchObject({ grandTotal: 1330, shippingTotal: 150 });
  });
});

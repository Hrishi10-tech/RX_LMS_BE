import { openRequestsRefusal } from './open-requests-message.util';

const req = (over: Partial<Parameters<typeof openRequestsRefusal>[1][number]> = {}) => ({
  serialNo: 'REQ-044', status: 'IN_USE', qtyRequested: 3, qtyIssued: 3, unit: 'NOS', holder: 'dhilipraj',
  itemName: '120E/5%/0201', ...over,
});

describe('why an item cannot be deleted', () => {
  it('names the request, who has it, and where to close it', () => {
    expect(openRequestsRefusal('delete', [req()])).toBe(
      'Cannot delete — 120E/5%/0201 is still on REQ-044 (3 NOS with dhilipraj, in use — close it on Dispositions or Returns).',
    );
  });

  it('points a not-yet-issued request to Inventory Requests, and a pending one to Approvals', () => {
    expect(openRequestsRefusal('delete', [req({ status: 'APPROVED' })])).toContain('approved but not issued — on Inventory Requests');
    expect(openRequestsRefusal('delete', [req({ status: 'PENDING' })])).toContain('waiting for approval — reject it on Approvals');
  });

  it('several items: counts them and lists the first few requests', () => {
    const many = Array.from({ length: 7 }, (_, i) => req({ serialNo: `REQ-${i}`, itemName: `Item ${i % 2}` }));
    const msg = openRequestsRefusal('delete', many);
    expect(msg).toMatch(/^Cannot delete — 2 items are still on REQ-0 /);
    expect(msg).toContain('and 2 more.');
  });
});

import { archiveBackorderNotice, archiveCancelNotice, archiveCancelReason, findSameNameInSet, groupBackordersForNotice, splitForArchive } from './archive-plan.util';

describe('splitForArchive', () => {
  it('cancels only requests with nothing issued, and leaves anything that left the store open', () => {
    const rows = [
      { id: 'pending', status: 'PENDING', qtyIssued: 0 },
      { id: 'approved', status: 'APPROVED', qtyIssued: 0 },
      { id: 'backordered', status: 'YET_TO_ISSUE', qtyIssued: 0 },
      { id: 'part-issued', status: 'YET_TO_ISSUE', qtyIssued: 2 },
      { id: 'in-use', status: 'IN_USE', qtyIssued: 3 },
      { id: 'overdue', status: 'OVERDUE', qtyIssued: 1 },
      { id: 'returning', status: 'RETURN_REQUESTED', qtyIssued: 1 },
    ];
    const { toCancel, staysOpen } = splitForArchive(rows);
    expect(toCancel.map((r) => r.id)).toEqual(['pending', 'approved', 'backordered']);
    expect(staysOpen.map((r) => r.id)).toEqual(['part-issued', 'in-use', 'overdue', 'returning']);
  });
});

describe('archive wording', () => {
  it('says what happened, who did it and why', () => {
    expect(archiveCancelReason('120E/5%/0201', 'Arun', 'replaced by 0402')).toBe(
      'Cancelled — 120E/5%/0201 was archived by Arun. Reason: replaced by 0402',
    );
    const r = { serialNo: 'REQ-051', itemName: '120E/5%/0201', requesterName: 'Dhilip' };
    expect(archiveCancelNotice(r, 'Arun', 'replaced by 0402', false)).toEqual({
      title: 'Request cancelled — REQ-051',
      message: 'REQ-051 for 120E/5%/0201 was cancelled — Arun archived the item. Reason: replaced by 0402',
    });
    expect(archiveCancelNotice(r, 'Arun', 'replaced by 0402', true).message).toBe(
      "Dhilip's request REQ-051 for 120E/5%/0201, which you approved, was cancelled: Arun archived the item. Reason: replaced by 0402",
    );
  });
});

describe('back-order notice to Procurement', () => {
  it('groups cancelled requests per live back-order indent and skips the ones without', () => {
    const ind = { id: 'i1', serialNo: 'IND-201' };
    const groups = groupBackordersForNotice([
      { serialNo: 'REQ-1', itemName: 'Relay', backorderIndent: ind },
      { serialNo: 'REQ-2', itemName: 'Relay', backorderIndent: null },
      { serialNo: 'REQ-3', itemName: 'Relay', backorderIndent: ind },
      { serialNo: 'REQ-4', itemName: 'Relay', backorderIndent: { id: 'i2', serialNo: 'IND-202' } },
    ]);
    expect(groups).toEqual([
      { indentId: 'i1', indentSerialNo: 'IND-201', itemName: 'Relay', requestSerialNos: ['REQ-1', 'REQ-3'] },
      { indentId: 'i2', indentSerialNo: 'IND-202', itemName: 'Relay', requestSerialNos: ['REQ-4'] },
    ]);
  });

  it('names the request, the indent and the reason, and leaves the buying decision to them', () => {
    const n = archiveBackorderNotice({ indentSerialNo: 'IND-201', itemName: 'Relay', requestSerialNos: ['REQ-1'] }, 'Arun', 'obsolete');
    expect(n.title).toBe('Back-order IND-201: request cancelled');
    expect(n.message).toBe(
      'REQ-1 for Relay was cancelled — Arun archived the item. Reason: obsolete. IND-201 was raised for it and is still open: decide whether to still buy it.',
    );
    expect(archiveBackorderNotice({ indentSerialNo: 'IND-9', itemName: 'X', requestSerialNos: ['A', 'B'] }, 'Arun', 'r').message)
      .toContain('A, B for X were cancelled');
  });
});

describe('findSameNameInSet', () => {
  it('matches the live-name index: trimmed, any case, same department', () => {
    expect(findSameNameInSet([
      { name: 'Relay', departmentId: 'd1' },
      { name: 'relay ', departmentId: 'd1' },
    ])).toEqual({ name: 'Relay', count: 2 });
    expect(findSameNameInSet([
      { name: 'Relay', departmentId: null },
      { name: 'RELAY', departmentId: null },
    ])?.count).toBe(2);
  });

  it('lets the same name through in different departments', () => {
    expect(findSameNameInSet([
      { name: 'Relay', departmentId: 'd1' },
      { name: 'Relay', departmentId: 'd2' },
      { name: 'Relay', departmentId: null },
    ])).toBeNull();
  });
});

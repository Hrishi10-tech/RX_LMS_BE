import { BomListStatus, DurationUnit, Nature, RequestStatus } from '@prisma/client';
import {
  LIVE_REQUEST_STATUSES,
  canReraiseOnBom,
  partitionForTeardown,
  teardownRequestWhere,
  teardownRequestData,
  lineLoanTerms,
  procuredLineLoanTerms,
  isItemVisibleToDepartment,
  historyPage,
  HISTORY_DEFAULT_TAKE,
  HISTORY_MAX_TAKE,
  batchDepartmentScope,
} from './bom-workflow.util';

describe('re-raise gates', () => {
  it('allows re-raise only on an approved BOM', () => {
    expect(canReraiseOnBom(BomListStatus.ROUTED)).toBe(true);
    expect(canReraiseOnBom(BomListStatus.COMPLETED)).toBe(true);
    // The revoke case: the BOM is back in the queue, nothing is approved.
    expect(canReraiseOnBom(BomListStatus.SUBMITTED)).toBe(false);
    expect(canReraiseOnBom(BomListStatus.DRAFT)).toBe(false);
    expect(canReraiseOnBom(BomListStatus.MANAGER_APPROVED)).toBe(false);
    expect(canReraiseOnBom(BomListStatus.REJECTED)).toBe(false);
  });

  it('treats waiting and out-with-the-requester requests as live, closed ones as not', () => {
    for (const s of [
      RequestStatus.PENDING,
      RequestStatus.APPROVED,
      RequestStatus.YET_TO_ISSUE,
      RequestStatus.IN_USE,
      RequestStatus.OVERDUE,
      RequestStatus.RETURN_REQUESTED,
    ]) {
      expect(LIVE_REQUEST_STATUSES).toContain(s);
    }
    for (const s of [RequestStatus.REJECTED, RequestStatus.RETURNED, RequestStatus.CONSUMED, RequestStatus.DISPOSED, RequestStatus.EMBEDDED]) {
      expect(LIVE_REQUEST_STATUSES).not.toContain(s);
    }
  });
});

describe('teardown of spawned requests', () => {
  it('rejects only un-issued requests and reports issued ones as left alone', () => {
    const { toReject, leftAlone } = partitionForTeardown([
      { id: 'a', status: RequestStatus.PENDING },
      { id: 'b', status: RequestStatus.APPROVED },
      { id: 'c', status: RequestStatus.YET_TO_ISSUE },
      { id: 'd', status: RequestStatus.IN_USE },
      { id: 'e', status: RequestStatus.OVERDUE },
      { id: 'f', status: RequestStatus.REJECTED },
    ]);
    expect(toReject.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    // Already-REJECTED is a previous teardown's debris: neither list.
    expect(leftAlone.map((r) => r.id)).toEqual(['d', 'e']);
  });

  it('filters on status in the write itself, so a request issued after the read is skipped', () => {
    expect(teardownRequestWhere(['a'])).toEqual({
      id: { in: ['a'] },
      status: { in: [RequestStatus.PENDING, RequestStatus.APPROVED, RequestStatus.YET_TO_ISSUE] },
    });
  });

  it('clears the back-order link on a torn-down request', () => {
    const at = new Date('2026-01-01T00:00:00Z');
    expect(teardownRequestData('u1', 'why', at)).toEqual({
      status: RequestStatus.REJECTED,
      approvedById: 'u1',
      approvedAt: at,
      rejectionReason: 'why',
      qtyShortfall: 0,
      backorderIndentId: null,
    });
  });
});

describe('loan terms for spawned requests', () => {
  const list = { durationValue: 1, durationUnit: DurationUnit.DAYS };
  const catalog = [
    { inventoryItemId: 'jig', nature: Nature.TEMPORARY, durationValue: 3, durationUnit: DurationUnit.WEEKS, inventoryItem: { name: 'Test jig' } },
    { inventoryItemId: 'res', nature: Nature.PERMANENT, durationValue: null, durationUnit: null, inventoryItem: { name: 'Resistor' } },
  ];

  it("uses the line's own nature and window, inheriting only blanks from the list", () => {
    expect(lineLoanTerms(catalog[0], list)).toEqual({ nature: Nature.TEMPORARY, durationValue: 3, durationUnit: DurationUnit.WEEKS });
    expect(lineLoanTerms(catalog[1], list)).toEqual({ nature: Nature.PERMANENT, durationValue: 1, durationUnit: DurationUnit.DAYS });
    // A stored 0 is treated as blank, not passed through.
    expect(lineLoanTerms({ nature: Nature.TEMPORARY, durationValue: 0, durationUnit: null }, list).durationValue).toBe(1);
  });

  it('traces a procured line back to its BOM line by inventory item', () => {
    expect(procuredLineLoanTerms({ inventoryItemId: 'jig', name: 'anything' }, catalog, list).nature).toBe(Nature.TEMPORARY);
    expect(procuredLineLoanTerms({ inventoryItemId: 'res', name: 'Resistor' }, catalog, list).nature).toBe(Nature.PERMANENT);
  });

  it('falls back to the catalog name when the line was shelved under a new item', () => {
    const t = procuredLineLoanTerms({ inventoryItemId: 'new-row', name: 'Test jig' }, catalog, list);
    expect(t).toEqual({ nature: Nature.TEMPORARY, durationValue: 3, durationUnit: DurationUnit.WEEKS });
  });

  it('issues a custom line PERMANENT instead of a 1-day loan', () => {
    const t = procuredLineLoanTerms({ inventoryItemId: 'custom-row', name: 'Custom bracket' }, catalog, list);
    expect(t.nature).toBe(Nature.PERMANENT);
  });

  it('does not guess when two catalog lines share the name', () => {
    const dupes = [
      { ...catalog[0], inventoryItemId: 'x' },
      { ...catalog[0], inventoryItemId: 'y', nature: Nature.PERMANENT },
    ];
    expect(procuredLineLoanTerms({ inventoryItemId: null, name: 'Test jig' }, dupes, list).nature).toBe(Nature.PERMANENT);
  });
});

describe('department visibility of an inventory item', () => {
  const chain = ['sub', 'parent'];
  it('allows shared, unassigned, own and ancestor items', () => {
    expect(isItemVisibleToDepartment({ departmentId: 'other', isShared: true }, chain)).toBe(true);
    expect(isItemVisibleToDepartment({ departmentId: null, isShared: false }, chain)).toBe(true);
    expect(isItemVisibleToDepartment({ departmentId: 'sub', isShared: false }, chain)).toBe(true);
    expect(isItemVisibleToDepartment({ departmentId: 'parent', isShared: false }, chain)).toBe(true);
  });
  it("refuses another department's private item", () => {
    expect(isItemVisibleToDepartment({ departmentId: 'other', isShared: false }, chain)).toBe(false);
  });
});

describe('history paging', () => {
  it('defaults, clamps, and ignores junk', () => {
    expect(historyPage()).toEqual({ take: HISTORY_DEFAULT_TAKE, skip: 0 });
    expect(historyPage(10, 20)).toEqual({ take: 10, skip: 20 });
    expect(historyPage(100000, 0)).toEqual({ take: HISTORY_MAX_TAKE, skip: 0 });
    expect(historyPage(NaN, NaN)).toEqual({ take: HISTORY_DEFAULT_TAKE, skip: 0 });
    expect(historyPage(-5, -1)).toEqual({ take: HISTORY_DEFAULT_TAKE, skip: 0 });
  });
});

describe('batch department scope', () => {
  it('leaves non-admins unscoped and pins an admin to their departments', () => {
    expect(batchDepartmentScope(null)).toEqual({});
    expect(batchDepartmentScope(['hw'])).toEqual({ departmentId: { in: ['hw'] } });
    // An admin with no departments sees nothing, not everything.
    expect(batchDepartmentScope([])).toEqual({ departmentId: { in: [] } });
  });
});

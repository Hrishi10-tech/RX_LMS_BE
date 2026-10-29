import { assetEditRefusal } from './fixed-asset-edit-guard.util';

const current = { condition: 'WORKING', purchaseValue: '1500.00', currentValue: '1200.00' };

describe('assetEditRefusal', () => {
  it('lets an unchanged re-save through for any role', () => {
    // The edit form resends every field; a Decimal "1500.00" must equal 1500.
    expect(
      assetEditRefusal({
        roles: ['INVENTORY'], current, postedPeriods: 3,
        next: { condition: 'WORKING', purchaseValue: 1500, currentValue: 1200 },
      }),
    ).toBeNull();
  });

  it('refuses setting DISPOSED through an edit', () => {
    expect(
      assetEditRefusal({ roles: ['SUPER_ADMIN'], current, postedPeriods: 0, next: { condition: 'DISPOSED' } }),
    ).toMatch(/Dispose/);
  });

  it('does not refuse an asset that is already DISPOSED being re-saved', () => {
    expect(
      assetEditRefusal({
        roles: ['ADMIN'], current: { ...current, condition: 'DISPOSED' }, postedPeriods: 0,
        next: { condition: 'DISPOSED' },
      }),
    ).toBeNull();
  });

  it('refuses a money change from a non-finance role', () => {
    for (const role of ['ADMIN', 'INVENTORY']) {
      expect(
        assetEditRefusal({ roles: [role], current, postedPeriods: 0, next: { currentValue: 900 } }),
      ).toMatch(/Only Finance/);
    }
  });

  it('allows Finance and Super Admin to change the current value even after posting', () => {
    for (const role of ['FINANCE', 'SUPER_ADMIN']) {
      expect(
        assetEditRefusal({ roles: [role], current, postedPeriods: 5, next: { currentValue: 900 } }),
      ).toBeNull();
    }
  });

  it('freezes the purchase value once depreciation is posted', () => {
    expect(
      assetEditRefusal({ roles: ['FINANCE'], current, postedPeriods: 1, next: { purchaseValue: 1600 } }),
    ).toMatch(/cannot change once depreciation/);
    expect(
      assetEditRefusal({ roles: ['FINANCE'], current, postedPeriods: 0, next: { purchaseValue: 1600 } }),
    ).toBeNull();
  });

  it('counts the reviewer of an approved proposal as signing off the change', () => {
    expect(
      assetEditRefusal({
        roles: ['ASSOCIATE_FINANCE', 'FINANCE'], current, postedPeriods: 0, next: { currentValue: 1000 },
      }),
    ).toBeNull();
  });

  it('treats clearing a value as a change', () => {
    expect(
      assetEditRefusal({ roles: ['ADMIN'], current, postedPeriods: 0, next: { currentValue: null } }),
    ).toMatch(/Only Finance/);
  });
});

import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ApproveBomStageDto } from './review-actions.dto';

// The reviewer's in-slip edits used to be an open @IsObject(), so nothing
// inside was checked: qty 0, a negative qty, or a negative custom line all
// reached the service, and the last one pulled the BOM total under the CEO
// threshold.
const errorsFor = async (reviewerEdits: unknown) => {
  const dto = plainToInstance(ApproveBomStageDto, { reviewerEdits });
  const errs = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
  return errs.length;
};

const ITEM = '6f1c1c9e-6f0a-4f43-9a63-0d1b2c3d4e5f';

describe('reviewer edits validation', () => {
  it('accepts the payload the approval slip sends', async () => {
    expect(
      await errorsFor({
        qtyUpdates: [{ itemId: ITEM, qty: 3 }],
        customQtyUpdates: [{ customItemId: ITEM, qty: 2.5 }],
        newItems: [{ inventoryItemId: ITEM, qty: 1 }],
        newCustomItems: [{ name: 'Bracket', qty: 4, unit: 'pcs' }],
      }),
    ).toBe(0);
  });

  it('refuses a zero or negative qty update', async () => {
    expect(await errorsFor({ qtyUpdates: [{ itemId: ITEM, qty: 0 }] })).toBeGreaterThan(0);
    expect(await errorsFor({ customQtyUpdates: [{ customItemId: ITEM, qty: -2 }] })).toBeGreaterThan(0);
  });

  it('refuses more than 2 decimals', async () => {
    expect(await errorsFor({ qtyUpdates: [{ itemId: ITEM, qty: 1.234 }] })).toBeGreaterThan(0);
  });

  it('refuses a negative custom line qty or price', async () => {
    expect(await errorsFor({ newCustomItems: [{ name: 'X', qty: -5, unit: 'pcs' }] })).toBeGreaterThan(0);
    expect(
      await errorsFor({ newCustomItems: [{ name: 'X', qty: 1, unit: 'pcs', estimatedUnitAmount: -100 }] }),
    ).toBeGreaterThan(0);
  });
});

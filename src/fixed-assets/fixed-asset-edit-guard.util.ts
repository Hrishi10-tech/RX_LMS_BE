/**
 * What a plain PATCH on a fixed asset may not do.
 *
 * Kept pure (no Prisma, no Nest) so the rules can be pinned by a spec; the
 * service does the lookups and passes the facts in.
 *
 *   - `condition: DISPOSED` is refused. Disposal has its own endpoint because
 *     it has to bring depreciation up to date, snapshot the book value and
 *     record the gain/loss; flipping the condition by hand did none of that.
 *   - `purchaseValue` / `currentValue` are money on the books, so only the
 *     roles that own the books (FINANCE, SUPER_ADMIN) may change them.
 *   - `purchaseValue` is frozen once any depreciation period is posted for the
 *     asset: every posted entry was computed from it, and changing the cost
 *     underneath them leaves the register disagreeing with its own history.
 *
 * Only a real CHANGE is refused. The edit form resends every field on every
 * save, so an unchanged cost or an asset that is already DISPOSED must pass.
 */

export const ASSET_MONEY_EDIT_ROLES: readonly string[] = ['SUPER_ADMIN', 'FINANCE'];

type Money = number | string | { toString(): string } | null | undefined;

export interface AssetEditGuardInput {
  /**
   * Roles signing off this edit. Normally just the caller's; for an approved
   * proposal it is the proposer AND the reviewer, since the reviewer's
   * approval is what authorises the change.
   */
  roles: readonly string[];
  current: { condition: string; purchaseValue: Money; currentValue: Money };
  next: { condition?: string | null; purchaseValue?: Money; currentValue?: Money };
  /** Depreciation entries already posted for this asset (any kind). */
  postedPeriods: number;
}

/** Same amount? Compared as numbers so a Decimal "1500.00" equals 1500. */
function sameMoney(a: Money, b: Money): boolean {
  const aNull = a === null || a === undefined || a === '';
  const bNull = b === null || b === undefined || b === '';
  if (aNull || bNull) return aNull === bNull;
  return Number(String(a)) === Number(String(b));
}

/** True when the edit would actually move the purchase value. */
export function purchaseValueChanges(current: Money, next: Money): boolean {
  return next !== undefined && !sameMoney(next, current);
}

/** Returns the reason to refuse, or null when the edit may go ahead. */
export function assetEditRefusal(input: AssetEditGuardInput): string | null {
  const { roles, current, next, postedPeriods } = input;

  if (next.condition === 'DISPOSED' && current.condition !== 'DISPOSED') {
    return 'Use Dispose to dispose of an asset — it records the book value and gain/loss, which editing the condition does not.';
  }

  const costChanged = purchaseValueChanges(current.purchaseValue, next.purchaseValue);
  const valueChanged = next.currentValue !== undefined && !sameMoney(next.currentValue, current.currentValue);
  if (!costChanged && !valueChanged) return null;

  if (!roles.some((r) => ASSET_MONEY_EDIT_ROLES.includes(r))) {
    return 'Only Finance can change the purchase value or current value of an asset.';
  }
  if (costChanged && postedPeriods > 0) {
    return 'The purchase value cannot change once depreciation has been posted for this asset — the posted periods were computed from it.';
  }
  return null;
}

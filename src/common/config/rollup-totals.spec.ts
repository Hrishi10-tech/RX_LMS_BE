import { rollupTotals, roundToPaisa } from './thresholds';

/**
 * An indent's lines must add up to its own total.
 *
 * Every line's `total` is stored in a `Decimal(14,2)` column, so the database
 * rounds each one to the paisa. This rule used to sum the UNROUNDED products
 * and round once at the end, which is a different number — so the lines on
 * screen did not add up to the total beside them, and the gap was the
 * system's own invention rather than anything anyone had typed.
 *
 * Found by creating real indents and comparing the stored line sum against
 * the stored grand total: three lines of 0.335 stored 1.02 and claimed 1.01;
 * 3 x 33.333 + 7 x 1.015 stored 107.11 and claimed 107.10.
 *
 * The rule is shared by create, update, quotations and vendor allocations, so
 * this one test covers all four.
 */
describe('rollupTotals', () => {
  /** What the database will hold for a line, i.e. rounded to the paisa. */
  const stored = (qty: number, unitAmount: number) => Math.round(qty * unitAmount * 100) / 100;

  const reconciles = (lines: { qty: number; unitAmount: number; currency?: string }[]) => {
    const lineSum = Math.round(lines.reduce((s, l) => s + stored(l.qty, l.unitAmount), 0) * 100) / 100;
    const { grandTotal } = rollupTotals(lines);
    return { lineSum, grandTotal };
  };

  it('three lines of 0.335 add up to what the lines say', () => {
    const { lineSum, grandTotal } = reconciles([
      { qty: 1, unitAmount: 0.335 },
      { qty: 1, unitAmount: 0.335 },
      { qty: 1, unitAmount: 0.335 },
    ]);
    expect(grandTotal).toBe(lineSum);
    expect(grandTotal).toBe(1.02);
  });

  it('a repeating decimal and a half-paisa still reconcile', () => {
    const { lineSum, grandTotal } = reconciles([
      { qty: 3, unitAmount: 33.333 },
      { qty: 7, unitAmount: 1.015 },
    ]);
    expect(grandTotal).toBe(lineSum);
  });

  it('the ordinary cases are unchanged', () => {
    expect(rollupTotals([{ qty: 1, unitAmount: 0.1 }, { qty: 1, unitAmount: 0.2 }]).grandTotal).toBe(0.3);
    expect(rollupTotals([{ qty: 7, unitAmount: 1.11 }, { qty: 13, unitAmount: 2.22 }]).grandTotal).toBe(36.63);
    expect(rollupTotals([{ qty: 1, unitAmount: 999999.99 }, { qty: 1, unitAmount: 0.01 }]).grandTotal).toBe(1000000);
  });

  it('an empty list is zero, not NaN', () => {
    expect(rollupTotals([]).grandTotal).toBe(0);
  });

  it('rounds the exact half the way the database does, not the way the float does', () => {
    // 1.005 is stored in binary as 1.0049999999999998934, so
    // `Math.round(n * 100) / 100` rounds it DOWN to 1.00 — while Postgres,
    // handed the decimal, rounds half away from zero and stores 1.01. Two
    // such lines then sat in the database as 2.02 under a total of 2.00.
    // Verified against the database: SELECT 1.005::numeric(14,2) is 1.01.
    expect(roundToPaisa(1.005)).toBe(1.01);
    expect(roundToPaisa(-1.005)).toBe(-1.01);
    expect(rollupTotals([{ total: 1.005 } as any, { total: 1.005 } as any]).grandTotal).toBe(2.02);
  });

  it('leaves values that are not on the half alone', () => {
    expect(roundToPaisa(1.014)).toBe(1.01);
    expect(roundToPaisa(1.015)).toBe(1.02);
    expect(roundToPaisa(33.333)).toBe(33.33);
    expect(roundToPaisa(0.1)).toBe(0.1);
    expect(roundToPaisa(999999.99)).toBe(999999.99);
    expect(roundToPaisa(0)).toBe(0);
  });
});

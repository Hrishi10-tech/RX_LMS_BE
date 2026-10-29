import { Prisma } from '@prisma/client';

// Currencies with an unambiguous single-glyph symbol. Everything else (AED,
// SGD, AUD, CAD, CNY…) prints its ISO code as a prefix instead — clearer than
// guessing a symbol that collides ('$' is shared by USD/AUD/CAD/SGD) and safe
// for any code the live FX table might add later.
const SYMBOL: Readonly<Record<string, string>> = Object.freeze({
  INR: '₹',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
});

/**
 * Human-friendly money for notification + user-facing copy. One place so every
 * message renders an amount the SAME way — and, critically, never prints a ₹ on
 * a non-INR indent (the old hardcoded `₹${x}` did exactly that for a USD/EUR
 * order, which is simply wrong).
 *
 *   - INR groups in the Indian system (₹10,00,000) — how staff actually read it.
 *   - $, €, £, ¥ use the symbol with Western grouping ($1,000,000).
 *   - Any other code prints as a prefix ("AED 1,000").
 *   - Whole amounts drop the ".00"; fractional amounts keep 2dp — so "₹1,200",
 *     but "₹1,200.50" survives.
 */
export function fmtMoney(
  // Accepts a Prisma Decimal too — it stringifies to its numeric value, so
  // Number() coerces it correctly without pulling the Prisma type in here.
  amount: number | string | { toString(): string } | null | undefined,
  currency?: string | null,
): string {
  const n = Number(amount ?? 0);
  const value = Number.isFinite(n) ? n : 0;
  const code = (currency || 'INR').toUpperCase().trim();
  const hasFraction = Math.round(value * 100) % 100 !== 0;
  const num = value.toLocaleString(code === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: 2,
  });
  const sym = SYMBOL[code];
  return sym ? `${sym}${num}` : `${code} ${num}`;
}

/**
 * Money must never be computed with JS floats. `qty × unitAmount` and summing
 * those products across hundreds of BOM/quotation lines drifts cents
 * (0.1 * 3 === 0.30000000000000004), and a one-cent drift can spuriously flip a
 * re-approval gate ("firm price changed"). These helpers keep every money
 * computation in Prisma.Decimal and only cross back to `number` at the 2dp
 * boundary the Decimal(14,2) columns expect. Same approach depreciation uses.
 */

/**
 * Coerce any numeric-ish value (number | string | Prisma.Decimal | an object
 * with toString) to a Decimal, defaulting null/empty/non-finite/garbage to 0 —
 * matching the old Number()-based code's tolerance for dirty input.
 */
export function toDecimal(x: unknown): Prisma.Decimal {
  if (x == null) return new Prisma.Decimal(0);
  if (x instanceof Prisma.Decimal) return x;
  try {
    const v = typeof x === 'object' ? (x as { toString(): string }).toString() : (x as string | number);
    const d = new Prisma.Decimal(v);
    return d.isFinite() ? d : new Prisma.Decimal(0);
  } catch {
    return new Prisma.Decimal(0);
  }
}

/** qty × unitAmount as an exact Decimal, rounded to 2dp for storage. */
export function lineTotalDec(qty: unknown, unitAmount: unknown): Prisma.Decimal {
  return toDecimal(qty).times(toDecimal(unitAmount)).toDecimalPlaces(2);
}

/**
 * Round a numeric-ish value to 2dp and return a JS number that fits a
 * Decimal(14,2) column exactly. Use only at the boundary where a `number` is
 * required (API shape / gate comparison); keep intermediate math in Decimal.
 */
export function money2(x: unknown): number {
  return toDecimal(x).toDecimalPlaces(2).toNumber();
}

/**
 * fmtMoney for NOTIFICATION copy, where a zero amount is noise rather than
 * information.
 *
 * An indent raised without prices (the "price TBD" case) carries grandTotal 0,
 * and fmtMoney faithfully renders that as "₹0" — which in a banner reads as
 * "this costs nothing" instead of "we don't know yet". Returns null for a
 * zero/absent amount so callers can drop the clause entirely:
 *
 *   const money = fmtMoneyOrTbd(indent.grandTotal, indent.currency);
 *   `Approved${money ? ` · ${money}` : ''}`
 */
export function fmtMoneyOrTbd(
  amount: number | string | { toString(): string } | null | undefined,
  currency?: string | null,
): string | null {
  const n = Number(amount ?? 0);
  if (!Number.isFinite(n) || n === 0) return null;
  return fmtMoney(n, currency);
}

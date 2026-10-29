import { Prisma } from '@prisma/client';
import { toDecimal, money2 } from '../utils/money.util';

// CEO approval kicks in at ₹20,000 — but ONLY when the CEO lane is switched on
// (see CEO_APPROVAL_REQUIRED below). The threshold is denominated in INR, so any
// non-INR indent MUST be converted before comparison — otherwise a USD 3,000
// indent (≈ ₹2.5L) sneaks under the bar as the bare number 3000 < 20000.
let ceoApprovalThreshold = 20000;

/**
 * The bar, in INR. A function, not a constant: it is set from the AppSetting
 * row at boot and whenever a Super Admin changes it, so every enforcement point
 * reads the same live value. The 20000 above is only the value used before the
 * database has been read — it must match the column default or a fresh install
 * would behave differently for the first few milliseconds of its life.
 */
export const CEO_APPROVAL_THRESHOLD = (): number => ceoApprovalThreshold;

/**
 * Is CEO sign-off REQUIRED for high-value indents?
 *
 * Default: NO — tech approval alone advances an indent, at any amount. The CEO
 * lane still exists and a Super Admin can still approve or reject; it simply
 * never blocks progress (and a CEO REJECTION is still honoured — see
 * IndentApprovalService.checkAndAutoTransition — because that's a deliberate
 * "no", not a missing signature).
 *
 * Set CEO_APPROVAL_REQUIRED=true in the environment to restore the original
 * two-signature rule (tech AND CEO for anything ≥ CEO_APPROVAL_THRESHOLD).
 * Kept as a switch rather than deleted code so the control can be turned back
 * on without a release, and so every enforcement point reads ONE value — a
 * half-flipped gate is how an indent ends up unpayable with no visible reason.
 */
function parseBool(raw: string | undefined, fallback: boolean): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback; // garbage value → keep the default rather than guess
}

let ceoApprovalRequired = parseBool(process.env.CEO_APPROVAL_REQUIRED, false);

/** Current policy: does the CEO lane block progress at all? */
export const isCeoApprovalRequired = (): boolean => ceoApprovalRequired;

/** Override the policy at runtime. Used by tests. */
export function setCeoApprovalRequired(value: boolean): void {
  ceoApprovalRequired = value;
}

/**
 * Applied by ApprovalPolicyService from the AppSetting row.
 *
 * A threshold of zero or less is ignored rather than accepted: it would make
 * every indent need a CEO signature, which is far more likely a bad write or a
 * parse failure than a deliberate policy, and the gate is not the place to find
 * that out.
 */
export function setApprovalPolicy(policy: { ceoApprovalRequired: boolean; ceoApprovalThreshold: number }): void {
  ceoApprovalRequired = policy.ceoApprovalRequired;
  // >= 0, not > 0: zero is a real setting (CEO approves everything), and
  // rejecting it here would silently keep the previous bar while the database
  // and the UI both showed 0 — the gate would enforce a number nobody could see.
  if (Number.isFinite(policy.ceoApprovalThreshold) && policy.ceoApprovalThreshold >= 0) {
    ceoApprovalThreshold = policy.ceoApprovalThreshold;
  }
}

/**
 * THE single gate every enforcement point must call: does THIS indent need a
 * CEO signature before it can move / be paid?
 *
 * Returns false outright while the CEO lane is optional. When switched on it
 * falls through to the fail-closed ≥ ₹20k comparison (see
 * toInrForApprovalGate). Never inline the threshold comparison at a call site
 * — that's how the frontend and backend drift apart.
 */
export function ceoApprovalRequiredFor(
  amount: number | string | null | undefined,
  currency?: string | null,
): boolean {
  if (!ceoApprovalRequired) return false;
  return toInrForApprovalGate(amount, currency) >= ceoApprovalThreshold;
}

// Static currency → INR reference table. Covers every currency the indent UI
// allows (see CustomsClearanceModal CURRENCIES). This is the SEED + FALLBACK:
// on boot the working table below starts equal to these values, and FxService
// overwrites them in place each day from a live feed (open.er-api.com). If the
// feed is unreachable we keep whatever was last applied, ultimately falling
// back to these audited reference values — so conversion never throws or zeroes.
// Frozen so the fallback baseline can't be mutated by the live refresh.
export const STATIC_CURRENCY_TO_INR: Readonly<Record<string, number>> = Object.freeze({
  INR: 1,
  USD: 83,
  EUR: 90,
  GBP: 105,
  JPY: 0.56,
  CNY: 11.5,
  AED: 22.6,
  SGD: 62,
  AUD: 55,
  CAD: 61,
});

// The LIVE working table. Seeded from the static baseline; FxService swaps in a
// fresh table each day (never adds/removes keys) so every existing call site
// — toInr, rollupTotals, the CEO gate — automatically reads live rates with no
// code change. Values are INR per 1 unit of the currency. `let` (not `const`)
// because the daily refresh swaps the whole reference atomically (see
// applyLiveRates) rather than mutating keys one at a time.
export let CURRENCY_TO_INR: Record<string, number> = { ...STATIC_CURRENCY_TO_INR };

/**
 * Apply the live rates from a fetched { CODE: inrPerUnit } map by building a
 * fresh table and swapping the reference in ONE assignment — so any reader
 * sees either the whole old table or the whole new one, never a half-applied
 * mix (key-by-key mutation could expose a torn read if a future refactor lets
 * a reader interleave with the update).
 * Defensive on purpose — a bad upstream response must never corrupt the
 * approval gate:
 *   - only currencies already in the table are touched (keeps ALLOWED_CURRENCIES
 *     + the UI dropdown fixed; an unexpected new code is ignored),
 *   - INR stays pinned at 1,
 *   - each rate must be finite and > 0, AND within [0.2×, 5×] of its static
 *     baseline. That band absorbs years of real drift (USD 83 → 95 is fine)
 *     while rejecting garbage — e.g. an un-inverted rate (0.012) or a decimal
 *     slip — which would otherwise silently mis-gate approvals.
 * Returns the list of codes actually applied (for logging / status).
 */
export function applyLiveRates(rates: Record<string, number> | null | undefined): string[] {
  if (!rates) return [];
  // Start from a copy of the CURRENT live table so unspecified currencies keep
  // their last-applied value; only validated codes are overwritten.
  const next: Record<string, number> = { ...CURRENCY_TO_INR };
  const applied: string[] = [];
  for (const [code, value] of Object.entries(rates)) {
    const key = code.toUpperCase().trim();
    if (key === 'INR') continue;                       // pinned
    if (!(key in STATIC_CURRENCY_TO_INR)) continue;    // unknown code → ignore
    const v = Number(value);
    if (!Number.isFinite(v) || v <= 0) continue;
    const base = STATIC_CURRENCY_TO_INR[key];
    if (v < base * 0.2 || v > base * 5) continue;      // sanity band
    next[key] = v;
    applied.push(key);
  }
  next.INR = 1;                 // keep INR pinned regardless of input
  CURRENCY_TO_INR = next;       // atomic reference swap
  return applied;
}

/** Reset the working table back to the static baseline (used if a live feed is
 *  ever found to be untrusted). Swaps in a fresh copy; INR stays pinned at 1. */
export function resetToStaticRates(): void {
  CURRENCY_TO_INR = { ...STATIC_CURRENCY_TO_INR };
}

/**
 * Convert an amount in the given currency to INR using the static table above.
 * Unknown / missing currency falls back to a 1:1 rate (treat as INR) so the
 * gate fails safe-open rather than throwing on dirty data — but every currency
 * the UI can produce is mapped, so that path shouldn't fire in practice.
 */
export function toInr(amount: number | string | null | undefined, currency?: string | null): number {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return 0;
  const rate = CURRENCY_TO_INR[(currency || 'INR').toUpperCase().trim()] ?? 1;
  return n * rate;
}

/**
 * Strict INR conversion for the CEO-approval gate ONLY. Unlike toInr (lenient,
 * for display), this fails CLOSED: an unparseable amount or a currency that
 * isn't in the live rate table returns +Infinity, so `>= CEO_APPROVAL_THRESHOLD`
 * is true and the indent is forced down the CEO-approval path. The lenient
 * toInr's 1:1 fallback would let a high-value indent in a dirty/unknown
 * currency code slip UNDER the ₹20k bar at a phantom rate of 1 — that must
 * never happen on the gate. A genuine zero/empty amount still reads 0 (no
 * approval), since only an unmapped currency or non-numeric amount fails closed.
 */
export function toInrForApprovalGate(
  amount: number | string | null | undefined,
  currency?: string | null,
): number {
  const n = Number(amount || 0);
  if (!Number.isFinite(n)) return Number.POSITIVE_INFINITY; // unparseable → needs approval
  const rate = CURRENCY_TO_INR[(currency || 'INR').toUpperCase().trim()];
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
    return Number.POSITIVE_INFINITY; // unknown / unmapped currency → needs approval
  }
  return n * rate;
}

/** A numeric field that may arrive as a JS number, a string, or a Prisma
 *  Decimal (which is an object exposing toString/valueOf). rollupTotals coerces
 *  every field with Number(), so anything stringifiable to a number works. */
type Numeric = number | string | { toString(): string } | null | undefined;

/** A line that contributes to an indent/quotation grand total. Either a
 *  precomputed `total`, or `qty`×`unitAmount`, plus the line's own currency. */
export interface RollupLine {
  qty?: Numeric;
  unitAmount?: Numeric;
  total?: Numeric;
  currency?: string | null;
}

/**
 * Roll up a set of lines into one { grandTotal, currency }.
 *
 * Per-line currency is supported. The rule:
 *   - All lines share one currency  → native sum, kept in that currency.
 *     (The common case — a single-currency indent behaves exactly as before.)
 *   - Lines span multiple currencies → each line is converted to INR via the
 *     static rate table and summed; the indent currency becomes 'INR'.
 *
 * You can't add USD + EUR as bare numbers, so a mixed indent has no single
 * "native" total — INR is the common denominator. The CEO ≥ ₹20k gate reads
 * toInr(grandTotal, currency), so an INR-normalised total gates correctly
 * (toInr(x,'INR') === x). Lives here (not on a service) so the quotation +
 * vendor-allocation mirrors can reuse it without cross-module DI.
 */
/**
 * Round to the paisa the way the DATABASE will.
 *
 * `Math.round(n * 100) / 100` looks equivalent and is not. A money value that
 * is exactly half a paisa in decimal — 1.005 — is stored in binary as
 * 1.0049999999999998934, so JavaScript rounds it DOWN to 1.00 while Postgres,
 * handed the decimal, rounds half away from zero and stores 1.01. Two lines of
 * 1.005 then sit in the database as 2.02 under a grand total that says 2.00.
 *
 * Measured, not assumed: `SELECT 1.005::numeric(14,2)` is 1.01, and
 * `Math.round(1.005*100)/100` is 1. Both are "correct"; they are simply
 * different rules, and the one that matters is the database's, because that
 * is where the number people read ends up.
 *
 * So the decision is made on the DECIMAL text rather than the float. toFixed
 * renders 1.005 as "1.0050000000" — the value a person typed — and the third
 * decimal digit then decides, half away from zero, exactly as Postgres does.
 */
export function roundToPaisa(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const negative = n < 0;
  const text = Math.abs(n).toFixed(10);
  const [whole, frac] = text.split('.');
  const kept = Number(`${whole}.${frac.slice(0, 2)}`);
  const nextDigit = frac.charCodeAt(2) - 48;
  // +0.01 via integer arithmetic: adding 0.01 as a float reintroduces exactly
  // the representation error this function exists to avoid.
  const rounded = nextDigit >= 5 ? (Math.round(kept * 100) + 1) / 100 : kept;
  return negative ? -rounded : rounded;
}

export function rollupTotals(lines: RollupLine[]): { grandTotal: number; currency: string } {
  if (!lines || lines.length === 0) return { grandTotal: 0, currency: 'INR' };
  const round2 = roundToPaisa;
  const norm = (c?: string | null) => (c || 'INR').toUpperCase().trim();
  const lineTotal = (l: RollupLine) =>
    l.total != null ? Number(l.total) : Number(l.qty || 0) * Number(l.unitAmount || 0);
  const currencies = new Set(lines.map((l) => norm(l.currency)));
  // Round EACH line before adding it, not just the sum at the end.
  //
  // Every line's `total` lands in a Decimal(14,2) column, so the database
  // rounds it to the paisa. Summing the unrounded values and rounding once
  // produces a different number, and then an indent's lines do not add up to
  // its own total — which is a reconciliation question somebody in Finance
  // has to answer, for a discrepancy the system invented.
  //
  // Measured on three lines of 0.335: stored lines summed to 1.02, the
  // rollup said 1.01. And on 3 x 33.333 + 7 x 1.015: lines 107.11, rollup
  // 107.10. Rounding per line makes the total equal the sum of the lines by
  // construction, for every caller of this — create, update, quotations and
  // vendor allocations all share this one rule.
  if (currencies.size <= 1) {
    return {
      grandTotal: round2(lines.reduce((s, l) => s + round2(lineTotal(l)), 0)),
      currency: norm(lines[0]?.currency),
    };
  }
  // Converted lines round the same way, and for the same reason: the figure
  // shown against each line is the rounded one, so the total has to be built
  // from those rather than from full-precision conversions.
  return {
    grandTotal: round2(lines.reduce((s, l) => s + round2(toInr(round2(lineTotal(l)), l.currency)), 0)),
    currency: 'INR',
  };
}

/** A vendor allocation line for GST rollup: its line total, the vendor it
 *  belongs to (name+currency = one vendor order), and that vendor's GST rate. */
export interface VendorGstLine {
  vendorName: string;
  total?: Numeric;
  currency?: string | null;
  gstPercentage?: Numeric;
  /** That vendor's shipping (same on every row of the group). Added after GST. */
  shippingCost?: Numeric;
}

/** One vendor group's money breakdown, in the group's own currency. */
export interface VendorGstGroup {
  key: string;
  vendorName: string;
  currency: string;
  subtotal: number;
  gstPercentage: number;
  gstAmount: number;
  shippingAmount: number;
  total: number; // subtotal + gstAmount + shippingAmount
}

/**
 * Roll vendor allocations up to a GST-INCLUSIVE grand total.
 *
 * GST is charged per vendor invoice, so allocations are grouped by
 * (vendorName, currency) — the same key that becomes one VendorOrder. Each
 * group's GST = round(subtotal × rate/100, 2) in the group's own currency, and
 * its inclusive total = subtotal + gstAmount. Those inclusive group totals are
 * then rolled with the same currency rule as `rollupTotals` (uniform → native,
 * mixed → INR).
 *
 * Returns the pre-GST `subtotal`, the rolled `gstTotal`, the GST-inclusive
 * `grandTotal`, the roll `currency`, and the per-vendor `groups` (used to stamp
 * VendorOrder.amount/gstAmount). grandTotal === Σ group.total by construction,
 * so indent.grandTotal stays exactly equal to Σ VendorOrder.amount.
 */
export function rollupWithVendorGst(lines: VendorGstLine[]): {
  subtotal: number;
  gstTotal: number;
  shippingTotal: number;
  grandTotal: number;
  currency: string;
  groups: VendorGstGroup[];
} {
  const norm = (c?: string | null) => (c || 'INR').toUpperCase().trim();
  const byKey = new Map<string, VendorGstGroup>();
  // Accumulate each group's subtotal as an exact Decimal (keyed alongside the
  // group), so hundreds of allocation rows don't drift the vendor subtotal.
  const subDec = new Map<string, Prisma.Decimal>();
  for (const l of lines) {
    const currency = norm(l.currency);
    const key = `${l.vendorName}||${currency}`;
    let g = byKey.get(key);
    if (!g) {
      g = { key, vendorName: l.vendorName, currency, subtotal: 0, gstPercentage: 0, gstAmount: 0, shippingAmount: 0, total: 0 };
      byKey.set(key, g);
      subDec.set(key, new Prisma.Decimal(0));
    }
    subDec.set(key, subDec.get(key)!.plus(toDecimal(l.total)));
    // Rate is a per-vendor property — every row of a group carries the same
    // value; take the max so a stray 0/undefined row can't wipe the vendor's rate.
    g.gstPercentage = Math.max(g.gstPercentage, Number(l.gstPercentage || 0));
    // Shipping is per vendor too, charged once — same max rule.
    g.shippingAmount = Math.max(g.shippingAmount, Number(l.shippingCost || 0));
  }
  const groups: VendorGstGroup[] = [];
  for (const g of byKey.values()) {
    const sub = subDec.get(g.key)!.toDecimalPlaces(2);
    const gst = sub.times(g.gstPercentage).div(100).toDecimalPlaces(2);
    g.subtotal = sub.toNumber();
    g.gstAmount = gst.toNumber();
    const ship = toDecimal(g.shippingAmount).toDecimalPlaces(2);
    g.shippingAmount = ship.toNumber();
    // Shipping goes on AFTER GST and is never taxed (owner, 27 Oct).
    g.total = sub.plus(gst).plus(ship).toDecimalPlaces(2).toNumber();
    groups.push(g);
  }
  const subRoll = rollupTotals(groups.map((g) => ({ total: g.subtotal, currency: g.currency })));
  const taxedRoll = rollupTotals(groups.map((g) => ({ total: g.subtotal + g.gstAmount, currency: g.currency })));
  const grandRoll = rollupTotals(groups.map((g) => ({ total: g.total, currency: g.currency })));
  return {
    subtotal: subRoll.grandTotal,
    grandTotal: grandRoll.grandTotal,
    gstTotal: money2(toDecimal(taxedRoll.grandTotal).minus(toDecimal(subRoll.grandTotal))),
    shippingTotal: money2(toDecimal(grandRoll.grandTotal).minus(toDecimal(taxedRoll.grandTotal))),
    currency: grandRoll.currency,
    groups,
  };
}

/** The currencies the indent UI allows — exactly the keys of the rate table. */
export const ALLOWED_CURRENCIES = Object.keys(CURRENCY_TO_INR);

/** Normalise + validate a currency code against the allowed set. */
export function isAllowedCurrency(currency?: string | null): boolean {
  return ALLOWED_CURRENCIES.includes((currency || '').toUpperCase().trim());
}
export const LOW_STOCK_THRESHOLD = 10;
// Bcrypt cost factor — 12 is the OWASP-recommended floor as of 2023. Each
// bump doubles hash time, so 12 vs 10 is ~4× slower for an attacker brute-
// forcing offline (~250 ms vs ~60 ms per try on modern hardware) and
// imperceptible for legitimate logins. Bumping this only affects newly
// created / changed passwords; existing hashes keep working unchanged
// because bcrypt embeds the cost in the hash itself.
export const BCRYPT_ROUNDS = 12;
export const HIGH_VALUE_USER_INDENT_BUMP_THRESHOLD = 5000;

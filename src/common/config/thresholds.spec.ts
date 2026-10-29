import {
  toInr,
  toInrForApprovalGate,
  isAllowedCurrency,
  applyLiveRates,
  resetToStaticRates,
  rollupTotals,
  CURRENCY_TO_INR,
  STATIC_CURRENCY_TO_INR,
  CEO_APPROVAL_THRESHOLD,
  ceoApprovalRequiredFor,
  isCeoApprovalRequired,
  setCeoApprovalRequired,
} from './thresholds';

/**
 * Locks the FX/approval-gate behaviour the audit hardened:
 *  - B9  currency validation (isAllowedCurrency) is the guard every money path uses.
 *  - B10 the CEO-approval gate must fail CLOSED on dirty/unknown currency, never
 *        slip a high-value indent under ₹20k at a phantom 1:1 rate.
 *  - B11 applyLiveRates swaps the rate table atomically and rejects garbage.
 *
 * applyLiveRates mutates module-level state (CURRENCY_TO_INR), so every test
 * resets to the static baseline afterwards to stay isolated.
 */
describe('thresholds — FX + approval gate', () => {
  afterEach(() => resetToStaticRates());

  describe('toInr (lenient / display)', () => {
    it('passes INR through 1:1', () => {
      expect(toInr(1000, 'INR')).toBe(1000);
    });
    it('converts a known currency by the table rate', () => {
      expect(toInr(100, 'USD')).toBe(100 * STATIC_CURRENCY_TO_INR.USD);
    });
    it('is case/space-insensitive on the currency code', () => {
      expect(toInr(100, '  usd ')).toBe(100 * STATIC_CURRENCY_TO_INR.USD);
    });
    it('falls back to 1:1 for an unknown currency (fails OPEN — display only)', () => {
      expect(toInr(100, 'ZZZ')).toBe(100);
    });
    it('coerces null/NaN amount to 0', () => {
      expect(toInr(null, 'USD')).toBe(0);
      expect(toInr('not-a-number', 'USD')).toBe(0);
    });
  });

  describe('toInrForApprovalGate (B10 — fails CLOSED)', () => {
    it('matches toInr for clean, known currency', () => {
      expect(toInrForApprovalGate(100, 'USD')).toBe(100 * STATIC_CURRENCY_TO_INR.USD);
      expect(toInrForApprovalGate(5000, 'INR')).toBe(5000);
    });
    it('returns +Infinity for an unknown currency so the gate forces approval', () => {
      const gated = toInrForApprovalGate(100, 'ZZZ');
      expect(gated).toBe(Number.POSITIVE_INFINITY);
      expect(gated >= CEO_APPROVAL_THRESHOLD()).toBe(true);
    });
    it('returns +Infinity for an unparseable amount', () => {
      expect(toInrForApprovalGate('abc', 'INR')).toBe(Number.POSITIVE_INFINITY);
    });
    it('still reads a genuine zero as 0 (no spurious approval)', () => {
      expect(toInrForApprovalGate(0, 'INR')).toBe(0);
      expect(toInrForApprovalGate(null, 'USD')).toBe(0);
    });
    it('a high-value indent in a dirty currency can NEVER slip under the bar', () => {
      // The exact B10 attack: 3000 in an unmapped code. Lenient toInr would
      // read 3000 (< 20000) and skip CEO approval; the gate must force it.
      expect(toInr(3000, 'XzX')).toBeLessThan(CEO_APPROVAL_THRESHOLD()); // the bug, if used on the gate
      expect(toInrForApprovalGate(3000, 'XzX')).toBeGreaterThanOrEqual(CEO_APPROVAL_THRESHOLD());
    });
  });

  describe('isAllowedCurrency (B9)', () => {
    it('accepts every code in the rate table, case/space-insensitively', () => {
      expect(isAllowedCurrency('USD')).toBe(true);
      expect(isAllowedCurrency('usd')).toBe(true);
      expect(isAllowedCurrency('  inr ')).toBe(true);
    });
    it('rejects unknown / empty / null codes', () => {
      expect(isAllowedCurrency('ZZZ')).toBe(false);
      expect(isAllowedCurrency('')).toBe(false);
      expect(isAllowedCurrency(null)).toBe(false);
      expect(isAllowedCurrency(undefined)).toBe(false);
    });
  });

  describe('applyLiveRates (B11 — atomic + defensive)', () => {
    it('applies an in-band rate and swaps the table reference atomically', () => {
      const before = CURRENCY_TO_INR;
      const applied = applyLiveRates({ USD: 90 });
      expect(applied).toContain('USD');
      expect(CURRENCY_TO_INR.USD).toBe(90);
      // New object, not a mutation of the old one (no torn reads).
      expect(CURRENCY_TO_INR).not.toBe(before);
      expect(before.USD).toBe(STATIC_CURRENCY_TO_INR.USD); // old table untouched
    });
    it('rejects out-of-band rates (un-inverted / decimal slip)', () => {
      applyLiveRates({ USD: 5 }); // 5 < 83*0.2 → ignored
      expect(CURRENCY_TO_INR.USD).toBe(STATIC_CURRENCY_TO_INR.USD);
    });
    it('ignores unknown codes and keeps INR pinned at 1', () => {
      applyLiveRates({ ZZZ: 4, INR: 2 });
      expect(CURRENCY_TO_INR.ZZZ).toBeUndefined();
      expect(CURRENCY_TO_INR.INR).toBe(1);
    });
    it('drops non-finite / non-positive rates', () => {
      applyLiveRates({ USD: NaN as unknown as number, EUR: -3 });
      expect(CURRENCY_TO_INR.USD).toBe(STATIC_CURRENCY_TO_INR.USD);
      expect(CURRENCY_TO_INR.EUR).toBe(STATIC_CURRENCY_TO_INR.EUR);
    });
  });

  describe('rollupTotals', () => {
    it('keeps a single-currency indent in its native currency', () => {
      const { grandTotal, currency } = rollupTotals([
        { qty: 2, unitAmount: 50, currency: 'USD' },
        { total: 100, currency: 'USD' },
      ]);
      expect(currency).toBe('USD');
      expect(grandTotal).toBe(200);
    });
    it('normalises a mixed-currency indent to INR for the gate', () => {
      const { currency } = rollupTotals([
        { total: 100, currency: 'USD' },
        { total: 100, currency: 'EUR' },
      ]);
      expect(currency).toBe('INR');
    });
  });

  describe('ceoApprovalRequiredFor — the CEO lane switch', () => {
    // The switch is process-wide module state, so restore the default after
    // every case (same discipline as the FX rate table above).
    afterEach(() => setCeoApprovalRequired(false));

    it('defaults to CEO approval NOT required — tech approval alone is enough', () => {
      expect(isCeoApprovalRequired()).toBe(false);
    });

    it('never demands a CEO signature while optional, at any amount', () => {
      expect(ceoApprovalRequiredFor(500, 'INR')).toBe(false);
      expect(ceoApprovalRequiredFor(CEO_APPROVAL_THRESHOLD(), 'INR')).toBe(false);
      expect(ceoApprovalRequiredFor(50_000_000, 'INR')).toBe(false);
      expect(ceoApprovalRequiredFor(3000, 'USD')).toBe(false); // ≈ ₹2.5L
    });

    it('does NOT fail closed on a dirty currency while optional', () => {
      // toInrForApprovalGate returns +Infinity for an unmapped currency. That
      // fail-closed behaviour must stay scoped to the gate itself: with the CEO
      // lane switched off there is no gate to fail closed INTO, and returning
      // true here would strand the indent behind an approval nobody is asked for.
      expect(toInrForApprovalGate(3000, 'XzX')).toBe(Number.POSITIVE_INFINITY);
      expect(ceoApprovalRequiredFor(3000, 'XzX')).toBe(false);
    });

    it('restores the original ≥ ₹20k rule when switched back on', () => {
      setCeoApprovalRequired(true);
      expect(isCeoApprovalRequired()).toBe(true);
      expect(ceoApprovalRequiredFor(CEO_APPROVAL_THRESHOLD() - 1, 'INR')).toBe(false);
      expect(ceoApprovalRequiredFor(CEO_APPROVAL_THRESHOLD(), 'INR')).toBe(true);
      expect(ceoApprovalRequiredFor(3000, 'USD')).toBe(true);   // ≈ ₹2.5L, over the bar
    });

    it('still fails CLOSED on a dirty currency once switched on', () => {
      setCeoApprovalRequired(true);
      expect(ceoApprovalRequiredFor(3000, 'XzX')).toBe(true);
      expect(ceoApprovalRequiredFor('not-a-number', 'INR')).toBe(true);
    });

    it('reads a genuine zero as no approval needed even when switched on', () => {
      setCeoApprovalRequired(true);
      expect(ceoApprovalRequiredFor(0, 'INR')).toBe(false);
      expect(ceoApprovalRequiredFor(null, 'INR')).toBe(false);
    });
  });
});

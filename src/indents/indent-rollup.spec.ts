import { IndentStatus, VendorOrderStatus } from '@prisma/client';
import { deriveIndentRollupTarget } from './indents.service';

const {
  CANCELLED,
  PAID,
  ORDERED,
  IN_TRANSIT,
  RECEIVED,
} = VendorOrderStatus;

/**
 * The indent status-rollup transition table (A1) — the load-bearing fix for the
 * vendor-order → indent cluster (B1 stuck status, B2 stranded-on-all-cancelled,
 * B5 indent/order contradiction). Pure + exported precisely so this table can be
 * pinned without a DB.
 *
 * Status rank (forward-only band):
 *   READY_FOR_PAYMENT < AWAITING_PAYMENT < PAYMENT_DONE < ORDERED
 *   < IN_TRANSIT < PARTIALLY_RECEIVED < RECEIVED
 */
describe('deriveIndentRollupTarget', () => {
  it('returns null when there are no vendor orders', () => {
    expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [])).toBeNull();
  });

  describe('receive progression (B1)', () => {
    it('all active RECEIVED → RECEIVED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [RECEIVED, RECEIVED])).toBe(
        IndentStatus.RECEIVED,
      );
    });
    it('mixed (some RECEIVED, some in-flight) → PARTIALLY_RECEIVED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [RECEIVED, IN_TRANSIT])).toBe(
        IndentStatus.PARTIALLY_RECEIVED,
      );
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [RECEIVED, ORDERED])).toBe(
        IndentStatus.PARTIALLY_RECEIVED,
      );
    });
    it('all active IN_TRANSIT (none received) → IN_TRANSIT', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [IN_TRANSIT, IN_TRANSIT])).toBe(
        IndentStatus.IN_TRANSIT,
      );
    });
    it('all active ∈ {ORDERED,IN_TRANSIT} (none received) → ORDERED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.PAYMENT_DONE, [ORDERED, IN_TRANSIT])).toBe(
        IndentStatus.ORDERED,
      );
    });
    it('all active PAID (none ordered/shipped) → PAYMENT_DONE', () => {
      expect(deriveIndentRollupTarget(IndentStatus.AWAITING_PAYMENT, [PAID, PAID])).toBe(
        IndentStatus.PAYMENT_DONE,
      );
    });
  });

  describe('cancellation handling (B2)', () => {
    it('orders exist but ALL cancelled → CANCELLED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [CANCELLED, CANCELLED])).toBe(
        IndentStatus.CANCELLED,
      );
    });
    it('does not resurrect-then-cancel an already-RECEIVED indent', () => {
      expect(deriveIndentRollupTarget(IndentStatus.RECEIVED, [CANCELLED])).toBeNull();
    });
    it('is idempotent once CANCELLED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.CANCELLED, [CANCELLED])).toBeNull();
    });
    it('excludes cancelled orders from the active set', () => {
      // One received + one cancelled → the only ACTIVE order is received → RECEIVED.
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [RECEIVED, CANCELLED])).toBe(
        IndentStatus.RECEIVED,
      );
    });
  });

  describe('forward-only guard (never regress)', () => {
    it('does not drag RECEIVED back to ORDERED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.RECEIVED, [ORDERED, ORDERED])).toBeNull();
    });
    it('does not drag IN_TRANSIT back to ORDERED', () => {
      expect(deriveIndentRollupTarget(IndentStatus.IN_TRANSIT, [ORDERED, ORDERED])).toBeNull();
    });
    it('returns null when the target equals the current status (no-op)', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [ORDERED, ORDERED])).toBeNull();
    });
    it('does not act when the current status is outside the procurement band', () => {
      // An APPROVED indent (pre-procurement) has no rank → helper stays out of it.
      expect(deriveIndentRollupTarget(IndentStatus.APPROVED, [ORDERED, ORDERED])).toBeNull();
    });
    it('advances ORDERED → IN_TRANSIT (a legal forward move)', () => {
      expect(deriveIndentRollupTarget(IndentStatus.ORDERED, [IN_TRANSIT, IN_TRANSIT])).toBe(
        IndentStatus.IN_TRANSIT,
      );
    });
  });
});

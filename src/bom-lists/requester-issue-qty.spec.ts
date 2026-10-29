import { Prisma } from '@prisma/client';
import { requesterIssueQty } from './bom-fulfillment.service';

/**
 * B6: the quantity a BOM line reserves for the requester drives BOTH whether an
 * issue-request is spawned AND whether BOM completion may proceed. For a legal
 * over-allocation that keeps the whole line in stock, assignedToUserQty is an
 * explicit 0 — and `0 ?? qty` correctly yields 0, so no issue-request is spawned.
 * The original bug wasn't here: it was that indentDone still DEMANDED every line
 * appear in materialisedItemIds, so a 0-reserve line (which spawns nothing) left
 * the BOM stranded in ROUTED forever. The fix routes BOTH the spawn loop and
 * indentDone through this one predicate. These tests pin its contract:
 *   - explicit 0  → 0   (nothing to issue; completion must not wait on it)
 *   - null        → qty (no override → issue the full line qty)
 *   - Decimal/number inputs both coerce to a JS number.
 */
describe('requesterIssueQty (B6)', () => {
  it('returns the explicit assignedToUserQty when set (including 0)', () => {
    expect(requesterIssueQty({ assignedToUserQty: 0, qty: 5 })).toBe(0);
    expect(requesterIssueQty({ assignedToUserQty: 3, qty: 5 })).toBe(3);
  });

  it('falls back to qty only when assignedToUserQty is null', () => {
    expect(requesterIssueQty({ assignedToUserQty: null, qty: 5 })).toBe(5);
  });

  it('treats an explicit 0 as "nothing to issue" (not the full qty)', () => {
    // This is the exact B6 regression guard: 0 must NOT become qty.
    const qty = requesterIssueQty({ assignedToUserQty: 0, qty: 10 });
    expect(qty).toBe(0);
    expect(qty <= 0).toBe(true); // → indentDone treats the line as needing no request
  });

  it('coerces Prisma.Decimal inputs to a number', () => {
    expect(requesterIssueQty({ assignedToUserQty: new Prisma.Decimal(2), qty: new Prisma.Decimal(9) })).toBe(2);
    expect(requesterIssueQty({ assignedToUserQty: null, qty: new Prisma.Decimal(9) })).toBe(9);
    expect(requesterIssueQty({ assignedToUserQty: new Prisma.Decimal(0), qty: new Prisma.Decimal(9) })).toBe(0);
  });
});

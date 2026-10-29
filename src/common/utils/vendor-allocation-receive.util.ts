/**
 * Helpers for per-vendor delivery / receive on procurement indents.
 *
 * One indent's lines can be split across multiple vendors (VendorAllocation).
 * Each vendor's shipment arrives, is shelved and becomes claimable
 * independently; the indent sits in PARTIALLY_RECEIVED until every allocation
 * has landed, then flips to RECEIVED.
 */

/**
 * The "operational" allocations for an indent = the rows tied to its active
 * quotation (latest DRAFT / SUBMITTED version), falling back to legacy
 * indentId-only rows for pre-Quotation data.
 *
 * This mirrors the scoping used by VendorAllocationService.getAllocations and
 * IndentApprovalService so every reader agrees on which rows are live —
 * rejected / superseded-quotation allocations are kept for audit history and
 * must NOT count here.
 *
 * `tx` is any Prisma client (a transaction client or the base client) so
 * callers can run it inside the receive FOR UPDATE transaction.
 */
export async function findOperationalAllocations(tx: any, indentId: string) {
  const activeQ = await tx.quotation.findFirst({
    where: { indentId, status: { in: ['DRAFT', 'SUBMITTED'] } },
    orderBy: { version: 'desc' },
    select: { id: true },
  });
  return tx.vendorAllocation.findMany({
    where: activeQ ? { quotationId: activeQ.id } : { indentId },
    orderBy: { vendorName: 'asc' },
  });
}

/**
 * Derive an indent's receive status from its operational allocations' delivery
 * state. An allocation counts as "received" once it has an actualDeliveryDate.
 *
 *   - empty set / none received → 'NONE'   (caller leaves status untouched /
 *                                            uses the legacy all-or-nothing path)
 *   - some received             → 'PARTIALLY_RECEIVED'
 *   - all received              → 'RECEIVED'
 */
export function deriveReceiveStatus(
  allocs: Array<{ actualDeliveryDate: Date | null }>,
): 'NONE' | 'PARTIALLY_RECEIVED' | 'RECEIVED' {
  if (allocs.length === 0) return 'NONE';
  const received = allocs.filter((a) => a.actualDeliveryDate != null).length;
  if (received === 0) return 'NONE';
  return received === allocs.length ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
}

export interface ReceiptAlloc { id: string; indentItemId: string; allocatedQty: unknown; receivedQty?: unknown }
export interface ReceiptLine { indentItemId?: string | null; qty: unknown; name?: string | null }

/**
 * What one receive action does to each vendor allocation.
 *
 * Every pending allocation of the vendor used to be stamped delivered — lines
 * the clerk sent as 0 or left out took their full allocated quantity as
 * "received", and a short delivery (7 of 10) got a delivery date, so the
 * missing 3 could never be received and the indent read RECEIVED with goods
 * missing. Now:
 *   - only lines in this delivery move, by the quantity delivered;
 *   - a line is complete (gets its delivery date) only when everything
 *     allocated has arrived across deliveries; until then it stays pending;
 *   - receiving more than is still outstanding on a line is refused.
 *
 * A payload with no line ids at all (older callers that send items by
 * inventory id only) keeps the previous meaning: the whole shipment arrived.
 */
export function planVendorReceipt(
  allocs: ReceiptAlloc[],
  lines: ReceiptLine[],
): { updates: Array<{ id: string; receivedQty: number; complete: boolean }>; errors: string[] } {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const owed = (a: ReceiptAlloc) => Math.max(0, r2(Number(a.allocatedQty) - Number(a.receivedQty ?? 0)));
  const granular = lines.some((l) => !!l.indentItemId);
  if (!granular) {
    return {
      updates: allocs.map((a) => ({ id: a.id, receivedQty: r2(Number(a.allocatedQty)), complete: true })),
      errors: [],
    };
  }

  const wanted = new Map<string, { qty: number; name: string }>();
  for (const l of lines) {
    if (!l.indentItemId) continue;
    const q = Number(l.qty);
    if (!Number.isFinite(q) || q <= 0) continue;
    const w = wanted.get(l.indentItemId) ?? { qty: 0, name: String(l.name ?? 'A line') };
    w.qty = r2(w.qty + q);
    wanted.set(l.indentItemId, w);
  }

  const errors: string[] = [];
  const updates: Array<{ id: string; receivedQty: number; complete: boolean }> = [];
  for (const [itemId, w] of wanted) {
    const mine = allocs.filter((a) => a.indentItemId === itemId);
    const outstanding = r2(mine.reduce((s, a) => s + owed(a), 0));
    if (w.qty > outstanding) {
      errors.push(`"${w.name}": receiving ${w.qty} but only ${outstanding} is still to come on this order.`);
      continue;
    }
    let left = w.qty;
    for (const a of mine) {
      if (left <= 0) break;
      const take = Math.min(left, owed(a));
      if (take <= 0) continue;
      left = r2(left - take);
      const receivedQty = r2(Number(a.receivedQty ?? 0) + take);
      updates.push({ id: a.id, receivedQty, complete: receivedQty >= r2(Number(a.allocatedQty)) });
    }
  }
  return { updates, errors };
}

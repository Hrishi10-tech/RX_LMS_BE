/**
 * What a full send-to-Finance does with ONE vendor's existing orders.
 *
 * A vendor can have several orders on one indent: lines sent to Finance in
 * batches each open their own, and paying or ordering part of an order splits
 * it. The full send used to keep only one of them (whichever the database
 * returned last), so the others were never looked at. A vendor with order A
 * (paid, line 1 and the shipping) and order B (paid, line 2) had B retired and
 * refunded, A left paid, and a fresh order for lines 1 + 2 with shipping again
 * — line 1 and the shipping were paid twice.
 *
 * The rule now covers every order of the vendor:
 *   - CANCELLED orders are history; they are not touched again. (Retiring one
 *     a second time would open a refund for money that may never have moved.)
 *   - Every order that took money (PAID / ORDERED / IN_TRANSIT / RECEIVED) is
 *     retired, with its refund tracked, because the fresh order below charges
 *     its lines again at the re-quoted price. Leaving any of them paid is the
 *     double charge.
 *   - One unpaid order (the oldest) is reused for the fresh amount; any other
 *     unpaid order of the vendor is dropped, since no money moved on it and the
 *     reused one now carries all of the vendor's lines.
 *
 * Pure so the money rule can be tested without a database.
 */
export interface ResyncOrder {
  id: string;
  status: string;
}

export interface VendorResyncPlan<T extends ResyncOrder> {
  /** The unpaid order to update in place, or null to create a new one. */
  reuse: T | null;
  /** Orders that took money: cancel, and track their refund. */
  retire: T[];
  /** Extra unpaid orders: unlink their lines and delete them. */
  drop: T[];
}

/** `orders` is every order of ONE vendor (name + currency), oldest first. */
export function planVendorOrderResync<T extends ResyncOrder>(orders: T[]): VendorResyncPlan<T> {
  const live = orders.filter((o) => o.status !== 'CANCELLED');
  const unpaid = live.filter((o) => o.status === 'AWAITING_PAYMENT');
  return {
    reuse: unpaid[0] ?? null,
    retire: live.filter((o) => o.status !== 'AWAITING_PAYMENT'),
    drop: unpaid.slice(1),
  };
}

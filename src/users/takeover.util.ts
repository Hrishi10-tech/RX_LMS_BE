/**
 * Taking over a deactivated person's open work (owner's rules, 26 Oct).
 *
 * Several steps can only be done by whoever raised an item — claiming what
 * arrived, confirming a handover, starting a return, cancelling — so a
 * deactivated person's open indents, requests and BOMs would sit. At
 * deactivation each one is offered to: its responsible persons; if it has
 * none, the person's manager(s); if none, the admin of its department. The
 * first to take it becomes the owner. If there is nobody to offer it to, or
 * nobody takes it within TAKEOVER_ESCALATE_DAYS, Procurement (indents) or
 * Inventory (requests, BOMs) is told. Kept pure so the rules are pinned in a spec.
 */

export type TakeoverKind = 'INDENT' | 'REQUEST' | 'BOM';
export const TAKEOVER_KINDS: TakeoverKind[] = ['INDENT', 'REQUEST', 'BOM'];

/** Statuses in which an item still needs an owner. */
export const OPEN_STATUSES: Record<TakeoverKind, string[]> = {
  INDENT: ['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS', 'READY_FOR_PAYMENT', 'AWAITING_PAYMENT',
    'PAYMENT_DONE', 'ORDERED', 'IN_TRANSIT', 'PARTIALLY_RECEIVED'],
  // IN_USE / OVERDUE / RETURN_REQUESTED: the item is out with them — taking
  // over makes the new owner the holder who returns it.
  REQUEST: ['PENDING', 'APPROVED', 'YET_TO_ISSUE', 'IN_USE', 'OVERDUE', 'RETURN_REQUESTED'],
  BOM: ['DRAFT', 'SUBMITTED', 'MANAGER_APPROVED', 'ROUTED'],
};

/**
 * Statuses in which the escalation team may cancel instead of handing on:
 * nothing has moved yet — no money paid, no parts issued, nothing routed
 * (owner, 28 Oct). Past these, only handing it to someone is offered; the
 * new owner finishes, returns or receives it.
 */
export const CANCELLABLE_STATUSES: Record<TakeoverKind, string[]> = {
  INDENT: ['PENDING', 'APPROVED', 'QUOTATION_IN_PROGRESS', 'READY_FOR_PAYMENT', 'AWAITING_PAYMENT'],
  REQUEST: ['PENDING', 'APPROVED', 'YET_TO_ISSUE'],
  BOM: ['DRAFT', 'SUBMITTED', 'MANAGER_APPROVED'],
};

/** Offered but not taken for this long → Procurement / Inventory are told. One number to change. */
export const TAKEOVER_ESCALATE_DAYS = 2;

/** Who is told when nobody takes it: Procurement for indents, Inventory for requests and BOMs. */
export const ESCALATE_ROLE: Record<TakeoverKind, 'PROCUREMENT' | 'INVENTORY'> = {
  INDENT: 'PROCUREMENT', REQUEST: 'INVENTORY', BOM: 'INVENTORY',
};

/** The notification entity type an offer is filed under (one per kind, so the page can act on it). */
export const offerEntityType = (kind: TakeoverKind) => `TAKEOVER_${kind}`;

/**
 * Who is offered the item: the first non-empty group, in order — responsible
 * persons, then manager(s), then department admins. Never the owner.
 */
export function pickOfferees(ownerId: string, groups: string[][]): string[] {
  for (const g of groups) {
    const ids = [...new Set(g)].filter((id) => id && id !== ownerId);
    if (ids.length) return ids;
  }
  return [];
}

/** Has an offer waited long enough to tell Procurement / Inventory? */
export function escalationDue(deactivatedAt: Date | null, now: Date, days = TAKEOVER_ESCALATE_DAYS): boolean {
  if (!deactivatedAt) return false;
  return now.getTime() - deactivatedAt.getTime() >= days * 24 * 60 * 60 * 1000;
}

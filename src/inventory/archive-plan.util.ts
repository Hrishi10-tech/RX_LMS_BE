/**
 * What archiving an item does to the requests still open on it.
 *
 * Archive replaced "delete" (owner, 27 Oct). Delete refused outright while any
 * request was open, which left Inventory unable to retire a part that one
 * person happened to still have on their desk. Archive splits the open
 * requests in two instead:
 *
 *   - not issued yet (nothing left the store) → cancelled, with a reason the
 *     requester and their approver are told;
 *   - issued (the parts are with someone) → left alone, so returns and
 *     dispositions finish as usual against the archived item.
 *
 * Kept pure so the split and the wording are pinned in a spec.
 */
export const CANCEL_ON_ARCHIVE = ['PENDING', 'APPROVED', 'YET_TO_ISSUE'] as const;

type Splittable = { status: string; qtyIssued: number };

/** A request with nothing issued against it is cancelled; anything else stays open. */
export function splitForArchive<T extends Splittable>(rows: T[]): { toCancel: T[]; staysOpen: T[] } {
  const toCancel: T[] = [];
  const staysOpen: T[] = [];
  for (const r of rows) {
    if ((CANCEL_ON_ARCHIVE as readonly string[]).includes(r.status) && !(r.qtyIssued > 0)) toCancel.push(r);
    else staysOpen.push(r);
  }
  return { toCancel, staysOpen };
}

/** Stored on the request as its rejection reason, so every screen that shows one explains it. */
export function archiveCancelReason(itemName: string, actorName: string, reason: string): string {
  return `Cancelled — ${itemName} was archived by ${actorName}. Reason: ${reason}`;
}

/** The notice to the requester (and, worded for them, the approver). */
export function archiveCancelNotice(
  r: { serialNo: string; itemName: string; requesterName: string },
  actorName: string,
  reason: string,
  forApprover: boolean,
): { title: string; message: string } {
  return {
    title: `Request cancelled — ${r.serialNo}`,
    message: forApprover
      ? `${r.requesterName}'s request ${r.serialNo} for ${r.itemName}, which you approved, was cancelled: ${actorName} archived the item. Reason: ${reason}`
      : `${r.serialNo} for ${r.itemName} was cancelled — ${actorName} archived the item. Reason: ${reason}`,
  };
}

/**
 * Cancelled requests that had a back-order indent, grouped per indent.
 *
 * One indent can be carrying more than one request, and the notification
 * store keeps one row per person per thing it is about — so a notice per
 * request would quietly drop all but the first. One per indent, naming every
 * request on it, says the same thing once.
 */
export function groupBackordersForNotice<T extends { serialNo: string; itemName: string; backorderIndent: { id: string; serialNo: string } | null }>(
  cancelled: T[],
): { indentId: string; indentSerialNo: string; itemName: string; requestSerialNos: string[] }[] {
  const out = new Map<string, { indentId: string; indentSerialNo: string; itemName: string; requestSerialNos: string[] }>();
  for (const r of cancelled) {
    if (!r.backorderIndent) continue;
    const g = out.get(r.backorderIndent.id)
      ?? { indentId: r.backorderIndent.id, indentSerialNo: r.backorderIndent.serialNo, itemName: r.itemName, requestSerialNos: [] };
    g.requestSerialNos.push(r.serialNo);
    out.set(r.backorderIndent.id, g);
  }
  return [...out.values()];
}

/**
 * What Procurement is told when archiving cancels the request a back-order
 * indent was raised for. The indent itself is left alone (owner, 28 Oct): the
 * part may still be worth buying, and that is the buyer's call, not the
 * archive's — so the notice says what happened and leaves the decision there.
 */
export function archiveBackorderNotice(
  g: { indentSerialNo: string; itemName: string; requestSerialNos: string[] },
  actorName: string,
  reason: string,
): { title: string; message: string } {
  const reqs = g.requestSerialNos.join(', ');
  const one = g.requestSerialNos.length === 1;
  return {
    title: `Back-order ${g.indentSerialNo}: request${one ? '' : 's'} cancelled`,
    message:
      `${reqs} for ${g.itemName} ${one ? 'was' : 'were'} cancelled — ${actorName} archived the item. Reason: ${reason}. ` +
      `${g.indentSerialNo} was raised for ${one ? 'it' : 'them'} and is still open: decide whether to still buy it.`,
  };
}

/**
 * The first name that appears more than once among these rows in the same
 * department, matched the way the live-name unique index matches
 * (trimmed, case-insensitive, unassigned counts as one department).
 * Null when every row could be live at once.
 */
export function findSameNameInSet(rows: { name: string; departmentId: string | null }[]): { name: string; count: number } | null {
  const seen = new Map<string, { name: string; count: number }>();
  for (const r of rows) {
    const key = `${r.name.trim().toLowerCase()}|${r.departmentId ?? ''}`;
    const hit = seen.get(key) ?? { name: r.name.trim(), count: 0 };
    hit.count++;
    seen.set(key, hit);
  }
  for (const v of seen.values()) if (v.count > 1) return v;
  return null;
}

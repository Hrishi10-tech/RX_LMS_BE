/**
 * Why an item cannot be deleted, said so the clerk can act on it.
 *
 * "1 item(s) have active component requests. Resolve them first." left people
 * looking at an empty Inventory Requests page — the request holding the item
 * was already ISSUED, so it lived on Issue Slips / Dispositions / Returns, and
 * the message named neither it nor where to go (owner, 27 Oct). Kept pure so
 * the wording is pinned in a spec.
 */
export type OpenRequest = {
  serialNo: string;
  status: string;
  qtyRequested: number;
  qtyIssued: number;
  unit: string | null;
  holder: string;
  itemName: string;
};

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 1000) / 1000));

/** One request, with what it is and where to close it. */
export function describeOpenRequest(r: OpenRequest): string {
  const unit = r.unit ? ` ${r.unit}` : '';
  switch (r.status) {
    case 'PENDING':
      return `${r.serialNo} (${fmt(r.qtyRequested)}${unit} for ${r.holder}, waiting for approval — reject it on Approvals)`;
    case 'APPROVED':
    case 'YET_TO_ISSUE':
      return `${r.serialNo} (${fmt(r.qtyRequested)}${unit} for ${r.holder}, approved but not issued — on Inventory Requests)`;
    case 'RETURN_REQUESTED':
      return `${r.serialNo} (${fmt(r.qtyIssued)}${unit} with ${r.holder}, being returned — confirm it on Returns)`;
    case 'OVERDUE':
      return `${r.serialNo} (${fmt(r.qtyIssued)}${unit} with ${r.holder}, overdue — close it on Dispositions or Returns)`;
    default: // IN_USE
      return `${r.serialNo} (${fmt(r.qtyIssued)}${unit} with ${r.holder}, in use — close it on Dispositions or Returns)`;
  }
}

/** The whole refusal: which items, held by which requests (first few), and what to do. */
export function openRequestsRefusal(verb: string, open: OpenRequest[], shown = 5): string {
  const items = [...new Set(open.map((r) => r.itemName))];
  const head = items.length === 1 ? items[0] : `${items.length} items`;
  const list = open.slice(0, shown).map(describeOpenRequest).join('; ');
  const more = open.length > shown ? `; and ${open.length - shown} more` : '';
  return `Cannot ${verb} — ${head} ${open.length === 1 ? 'is still on' : 'are still on'} ${list}${more}.`;
}

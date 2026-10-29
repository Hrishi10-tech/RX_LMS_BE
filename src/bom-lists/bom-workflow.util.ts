import { BomListStatus, DurationUnit, Nature, RequestStatus } from '@prisma/client';

/**
 * Pure rules for the BOM workflow, kept out of the services so Jest can pin
 * them without a database (the service modules pull Nest + Prisma, which this
 * harness cannot load). Each block names the failure it exists to prevent.
 */

// ─── Re-raise ───────────────────────────────────────────────────────────────

// A BOM line may only be re-raised while the BOM itself is approved. Re-raise
// used to ignore the BOM's status, so after a revoke (BOM back at SUBMITTED)
// it created an APPROVED request for a BOM nobody had approved — and the
// re-approval then spawned a second one for the same line.
export const RERAISE_ALLOWED_BOM_STATUSES: ReadonlySet<BomListStatus> = new Set<BomListStatus>([
  BomListStatus.ROUTED,
  BomListStatus.COMPLETED,
]);

// A request in any of these states is still "live" for its line: waiting on
// approval or issue, or out with the requester. Re-raising while one exists is
// how calling re-raise N times produced N requests for the same line.
export const LIVE_REQUEST_STATUSES: readonly RequestStatus[] = [
  RequestStatus.PENDING,
  RequestStatus.APPROVED,
  RequestStatus.YET_TO_ISSUE,
  RequestStatus.IN_USE,
  RequestStatus.OVERDUE,
  RequestStatus.RETURN_REQUESTED,
];

export const canReraiseOnBom = (status: BomListStatus): boolean => RERAISE_ALLOWED_BOM_STATUSES.has(status);

// ─── Teardown (revise / send-back / revoke) ─────────────────────────────────

// The only request states a teardown may reject: nothing has left the shelf
// yet. The teardowns used to reject by id alone, so a request the clerk issued
// in the same moment (now IN_USE) was overwritten to REJECTED while the
// component sat with the requester.
export const TEARDOWN_REQUEST_STATUSES: readonly RequestStatus[] = [
  RequestStatus.PENDING,
  RequestStatus.APPROVED,
  RequestStatus.YET_TO_ISSUE,
];

const TEARDOWN_SET = new Set<RequestStatus>(TEARDOWN_REQUEST_STATUSES);

/**
 * Split a BOM's spawned requests into the ones a teardown rejects and the ones
 * it must leave alone because they have already been issued. Already-REJECTED
 * rows are neither — they are a previous teardown's debris.
 */
export function partitionForTeardown<T extends { status: RequestStatus }>(
  requests: T[],
): { toReject: T[]; leftAlone: T[] } {
  const toReject: T[] = [];
  const leftAlone: T[] = [];
  for (const r of requests) {
    if (TEARDOWN_SET.has(r.status)) toReject.push(r);
    else if (r.status !== RequestStatus.REJECTED) leftAlone.push(r);
  }
  return { toReject, leftAlone };
}

// The status filter goes in the WHERE, not just the pre-read: the pre-read is
// outside the row lock, so a request issued between the read and the write
// must still be skipped by the write itself.
export const teardownRequestWhere = (ids: string[]) => ({
  id: { in: ids },
  status: { in: [...TEARDOWN_REQUEST_STATUSES] },
});

// Clearing the back-order link matters as much as the status: a torn-down
// request that kept qtyShortfall + backorderIndentId still looked like it was
// owed stock, so the back-order claim could later try to fill a dead request.
export const teardownRequestData = (actorId: string, reason: string, at: Date) => ({
  status: RequestStatus.REJECTED,
  approvedById: actorId,
  approvedAt: at,
  rejectionReason: reason,
  qtyShortfall: 0,
  backorderIndentId: null,
});

// ─── Loan terms for a spawned request ───────────────────────────────────────

type LoanTerms = { nature: Nature; durationValue: number; durationUnit: DurationUnit };
type ListLoanDefaults = { durationValue: number; durationUnit: DurationUnit };
type CatalogLine = {
  inventoryItemId: string;
  nature: Nature | null;
  durationValue: number | null;
  durationUnit: DurationUnit | null;
  inventoryItem?: { name: string } | null;
};

/**
 * A BOM line's own nature + loan window, falling back to the list's duration
 * only where the line left it blank. Same rule routeBom applies to in-stock
 * lines. A 0 duration is treated as blank — older rows can carry one, and `??`
 * alone would pass it through.
 */
export function lineLoanTerms(line: Omit<CatalogLine, 'inventoryItemId'>, list: ListLoanDefaults): LoanTerms {
  return {
    nature: line.nature ?? Nature.PERMANENT,
    durationValue: line.durationValue && line.durationValue > 0 ? line.durationValue : list.durationValue,
    durationUnit: line.durationUnit ?? list.durationUnit,
  };
}

/**
 * Loan terms for the issue-request spawned when a procured BOM line lands.
 *
 * These used to be the LIST's nature/duration for every line — and the list
 * defaults to TEMPORARY for 1 DAY — so every procured component went OVERDUE
 * the day after it was handed over. The procured line is now traced back to
 * the BOM line it came from (by the inventory item it was shelved as, else by
 * the catalog name the indent line was copied from) and uses that line's own
 * terms. A line with no BOM catalog row behind it — a custom item — has no
 * nature of its own, so it is issued PERMANENT rather than as a 1-day loan.
 */
export function procuredLineLoanTerms(
  procured: { inventoryItemId: string | null; name: string },
  bomLines: CatalogLine[],
  list: ListLoanDefaults,
): LoanTerms {
  let source = procured.inventoryItemId
    ? bomLines.find((l) => l.inventoryItemId === procured.inventoryItemId)
    : undefined;
  if (!source) {
    // Name fallback only when it is unambiguous; two catalog lines sharing a
    // name could carry different terms, and guessing would be worse than the
    // PERMANENT default.
    const byName = bomLines.filter((l) => l.inventoryItem?.name === procured.name);
    if (byName.length === 1) source = byName[0];
  }
  if (source) return lineLoanTerms(source, list);
  return { nature: Nature.PERMANENT, durationValue: list.durationValue, durationUnit: list.durationUnit };
}

// ─── Department visibility of an inventory item ─────────────────────────────

/**
 * May a BOM raised in a department carry this inventory item? The same rule
 * the request gate applies (requests.service assertItemRequestable): shared
 * items and unassigned items are open to everyone, and a department draws on
 * its own shelves and its parents' (stock inherits up the tree). The BOM paths
 * skip that gate when they spawn requests, so without this check here a BOM
 * could carry another department's private stock straight through approval.
 *
 * `departmentChain` is the BOM's department plus its ancestors.
 */
export function isItemVisibleToDepartment(
  item: { departmentId: string | null; isShared: boolean },
  departmentChain: string[],
): boolean {
  if (item.isShared) return true;
  if (item.departmentId === null) return true;
  return departmentChain.includes(item.departmentId);
}

// ─── History paging ─────────────────────────────────────────────────────────

export const HISTORY_DEFAULT_TAKE = 50;
export const HISTORY_MAX_TAKE = 200;

/**
 * The history endpoints used to return every decided BOM ever (a super-admin
 * got the whole table). Clamp to a page: default 50, never more than 200, and
 * a missing / junk / negative value falls back rather than meaning "all".
 */
export function historyPage(take?: number, skip?: number): { take: number; skip: number } {
  const t = Number.isFinite(take) && (take as number) > 0 ? Math.floor(take as number) : HISTORY_DEFAULT_TAKE;
  const s = Number.isFinite(skip) && (skip as number) > 0 ? Math.floor(skip as number) : 0;
  return { take: Math.min(t, HISTORY_MAX_TAKE), skip: s };
}

// ─── Batch (clerk) scope ────────────────────────────────────────────────────

/**
 * Department filter for the inventory clerk's BOM batch views. INVENTORY and
 * SUPER_ADMIN span every department; an ADMIN only sees the departments they
 * administer. ADMIN used to pass the same role check as INVENTORY and so saw
 * every department's batches. `adminDepartmentIds` is null for non-ADMINs.
 */
export function batchDepartmentScope(adminDepartmentIds: string[] | null): { departmentId?: { in: string[] } } {
  if (adminDepartmentIds === null) return {};
  return { departmentId: { in: adminDepartmentIds } };
}

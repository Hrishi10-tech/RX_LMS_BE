/**
 * Which rows of a notification batch to actually insert.
 *
 * Callers often build recipient lists from joins (every AdminDepartment row,
 * requester + responsible persons + approvers) where the same person appears
 * more than once for the SAME event — without de-duping, each copy became its
 * own identical notification (the "4 identical Approval reminders" bug).
 *
 * The key is recipient AND the thing the row is about. Keyed on the recipient
 * alone, a batch covering several indents or loans — the overdue sweeps, the
 * aging checks, back-order claims — kept each person's first row and dropped
 * the rest: Finance with five indents waiting on payment heard about one, and
 * a user with three overdue loans was never told about the other two.
 *
 * Rows for recipients not in `liveIds` (deleted mid-flight) are dropped.
 */
export function dedupeNotificationRows<T extends { userId: string; relatedEntityId?: string | null }>(
  rows: T[],
  liveIds: Set<string>,
): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (!r.userId || !liveIds.has(r.userId)) return false;
    const key = `${r.userId}|${r.relatedEntityId ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

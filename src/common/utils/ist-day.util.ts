/**
 * IST day boundary — timezone-independent.
 *
 * The app is India-only (en-IN / INR throughout) and every date-only field
 * (asset warranty / maintenance dates, subscription expiry) is persisted at
 * **UTC midnight** of the picked calendar date: `<input type="date">` yields
 * "YYYY-MM-DD", which `new Date("YYYY-MM-DD")` parses as `…T00:00:00.000Z`.
 *
 * "Today" must therefore be the IST calendar date pinned to UTC midnight, so
 * it lines up with how those dates are stored. Deriving it from the server's
 * *local* date (`new Date(y, m, d)`) only matches when the host runs IST; on a
 * UTC host (e.g. the Docker image, which sets no TZ) it lags by one date
 * during the IST 00:00–05:30 window, shifting boundary items between the
 * overdue / due-soon buckets. This helper derives the boundary purely from the
 * epoch plus the fixed +5:30 offset (India has no DST), so the result is
 * correct on any host.
 *
 * @param at  instant to bucket (defaults to now)
 * @returns   UTC-midnight `Date` of `at`'s IST calendar day
 */
const IST_OFFSET_MS = 330 * 60_000; // +5:30, fixed — India observes no DST

export function startOfDayIST(at: Date = new Date()): Date {
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

/**
 * Is `d` on an IST calendar day before today? The test for "an expected
 * delivery date cannot be in the past".
 *
 * Compared by DAY, not instant. The old check — "earlier than one hour ago" —
 * rejected today itself: the order form sends a date-only pick as 12:00 local,
 * so "Mark ordered" with today's date failed every afternoon, and a bare
 * "YYYY-MM-DD" (UTC midnight = 05:30 IST) failed from 06:30 in the morning.
 */
export function isBeforeTodayIST(d: Date, now: Date = new Date()): boolean {
  return startOfDayIST(d).getTime() < startOfDayIST(now).getTime();
}

/**
 * A date as people here read it: "23 Oct 2026", in India time.
 *
 * Messages used `toDateString()` / `toLocaleDateString()`, which format in the
 * SERVER's zone — UTC on the host. Anything due between midnight and 5:30 am
 * IST was announced as the day before ("due back Wed" for a Thursday loan).
 */
export function fmtDateIST(d: Date | string | null | undefined): string {
  if (!d) return '';
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

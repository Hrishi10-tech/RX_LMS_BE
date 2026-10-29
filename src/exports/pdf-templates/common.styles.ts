import { StyleSheet } from '@react-pdf/renderer';

/**
 * Shared PDF styles. Audit reports look austere on purpose — heavy use of
 * borders + monospaced numerics so an auditor can scan totals quickly and
 * black-and-white printing still reads cleanly. No coloured chips here
 * (those don't survive photocopying / fax / scan-to-archive flows).
 */
export const styles = StyleSheet.create({
  page: {
    flexDirection: 'column',
    backgroundColor: '#FFFFFF',
    padding: 28,
    fontSize: 9,
    fontFamily: 'Helvetica',
    color: '#1f1f1f',
  },
  // Header band at the top of every page
  pageHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingBottom: 6,
    marginBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#1f1f1f',
  },
  headerTitle: {
    fontSize: 14,
    fontFamily: 'Helvetica-Bold',
    letterSpacing: 0.4,
  },
  headerMeta: {
    fontSize: 8,
    color: '#555',
    textAlign: 'right',
  },
  pageFooter: {
    position: 'absolute',
    bottom: 16,
    left: 28,
    right: 28,
    flexDirection: 'row',
    justifyContent: 'space-between',
    fontSize: 7,
    color: '#888',
    borderTopWidth: 0.5,
    borderTopColor: '#bbb',
    paddingTop: 4,
  },
  // Generic table primitives
  tableHeader: {
    flexDirection: 'row',
    backgroundColor: '#f2efe8',
    borderBottomWidth: 0.5,
    borderBottomColor: '#999',
    paddingVertical: 4,
    paddingHorizontal: 3,
  },
  tableHeaderCell: {
    fontFamily: 'Helvetica-Bold',
    fontSize: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.3,
    // Right-padding keeps adjacent columns visually separated. Without
    // this the header text from one column butts against the next
    // (e.g. "AMOUNT" + "VENDOR" rendered as "AMOUNTVENDOR" when
    // right-aligned amount column meets left-aligned vendor column).
    paddingRight: 4,
  },
  tableRow: {
    flexDirection: 'row',
    borderBottomWidth: 0.25,
    borderBottomColor: '#ddd',
    paddingVertical: 3,
    paddingHorizontal: 3,
  },
  tableRowAlt: {
    backgroundColor: '#fafaf7',
  },
  tableCell: {
    fontSize: 8,
    // See tableHeaderCell comment — same reason.
    paddingRight: 4,
  },
  mono: {
    fontFamily: 'Courier',
  },
  bold: { fontFamily: 'Helvetica-Bold' },
  // Detail card layout (used in detailed PDFs — one indent/request per page)
  detailCard: {
    marginBottom: 8,
  },
  detailRow: {
    flexDirection: 'row',
    marginBottom: 2,
  },
  detailLabel: {
    fontFamily: 'Helvetica-Bold',
    fontSize: 8,
    width: 95,
    color: '#555',
  },
  detailValue: {
    fontSize: 9,
    flex: 1,
  },
  sectionHeading: {
    fontFamily: 'Helvetica-Bold',
    fontSize: 10,
    marginTop: 10,
    marginBottom: 4,
    paddingBottom: 2,
    borderBottomWidth: 0.5,
    borderBottomColor: '#999',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  // Totals row at the end of a list table
  totalsRow: {
    flexDirection: 'row',
    backgroundColor: '#e8e3d4',
    borderTopWidth: 0.5,
    borderTopColor: '#666',
    paddingVertical: 4,
    paddingHorizontal: 3,
    marginTop: 2,
  },
});

/**
 * Format a number with thousand separators, no decimals. Used for amount
 * columns where the currency lives in its own column.
 */
export function fmtAmount(n: number | string | null | undefined): string {
  const num = typeof n === 'number' ? n : parseFloat(String(n ?? 0));
  if (!Number.isFinite(num)) return '—';
  return num.toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/**
 * Compact dd-MMM-yyyy formatter — same width regardless of locale, safer
 * for tabular columns than ISO or long-form English month names.
 */
export function fmtDate(d: Date | string | null | undefined): string {
  if (!d) return '—';
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(date.getTime())) return '—';
  const dd = String(date.getDate()).padStart(2, '0');
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()];
  const yyyy = date.getFullYear();
  return `${dd}-${month}-${yyyy}`;
}

/**
 * dd-MMM-yyyy HH:mm — used in detail PDFs where timestamps matter
 * (approval audit trail, payment confirmation).
 */
export function fmtDateTime(d: Date | string | null | undefined): string {
  if (!d) return '—';
  const date = d instanceof Date ? d : new Date(d);
  if (isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${fmtDate(date)} ${hh}:${mm}`;
}

/**
 * SCREAMING_SNAKE workflow status → human, reader-friendly text for slips.
 * Mirrors the frontend's canonical LABEL_MAP (statusStyles.ts) so a downloaded
 * indent/request slip speaks the SAME words the user sees in the app — a
 * hardware reader shouldn't have to decode "QUOTATION_IN_PROGRESS" or wonder
 * what "IN_USE" means. Jargon codes get an explicit phrase; everything else
 * falls back to Title Case (so "PENDING" prints as "Pending", not shouting).
 *
 * BOM statuses stay on their own BOM_STATUS_LABEL — that enum carries
 * different lifecycle wording (e.g. ROUTED → "Approved — in progress").
 */
const WORKFLOW_STATUS_LABEL: Record<string, string> = {
  QUOTATION_IN_PROGRESS: 'Quoting',
  READY_FOR_PAYMENT: 'Ready for Payment',
  AWAITING_PAYMENT: 'Awaiting Payment',
  PAYMENT_DONE: 'Payment Done',
  IN_TRANSIT: 'In Transit',
  PARTIALLY_RECEIVED: 'Partly Received',
  IN_USE: 'Issued',
  YET_TO_ISSUE: 'Yet to Issue',
  RETURN_REQUESTED: 'Return Requested',
};

export function humanStatus(status: string | null | undefined): string {
  if (!status) return '';
  const key = String(status).toUpperCase();
  return (
    WORKFLOW_STATUS_LABEL[key] ||
    key.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

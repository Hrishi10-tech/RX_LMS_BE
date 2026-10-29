// Friendly labels for the payment-method codes (stored as raw strings:
// ONLINE / WIRE_TRANSFER / CHEQUE / CASH / OTHER). One place so notification +
// audit copy never leaks the SCREAMING_CASE enum into a sentence a finance user
// reads ("...over for payment by WIRE_TRANSFER"). Labels mirror the Finance UI
// dropdown (FinanceIndentsPage METHOD_LABELS) so the two never drift.
const PAYMENT_METHOD_LABEL: Readonly<Record<string, string>> = Object.freeze({
  ONLINE: 'Online',
  WIRE_TRANSFER: 'Wire / NEFT / RTGS',
  CHEQUE: 'Cheque',
  CASH: 'Cash',
  OTHER: 'Other',
  // Indent-level rollup value when vendors used different methods. Never used
  // by methodSummary (which lists them out) but kept here as a safe fallback.
  MULTIPLE: 'multiple methods',
});

/**
 * Human-friendly payment-method label for user-facing copy. Unknown codes fall
 * back to a Title-cased, space-separated form of the raw value so a new method
 * added later still reads reasonably instead of showing SCREAMING_CASE.
 */
export function fmtPaymentMethod(method: string | null | undefined): string {
  const code = (method || '').toUpperCase().trim();
  if (!code) return '';
  if (PAYMENT_METHOD_LABEL[code]) return PAYMENT_METHOD_LABEL[code];
  return code
    .toLowerCase()
    .split('_')
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(' ');
}

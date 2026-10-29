import { Prisma, VendorAllocation } from '@prisma/client';

/**
 * The row a rejected quote's vendor allocation becomes on the re-quote DRAFT.
 *
 * Only the quote-time fields copy — what procurement planned and what the
 * admin compares options on. vendorOrderId stays null (no order exists for a
 * quote that was just sent back) and the post-ORDERED delivery fields are left
 * at their defaults.
 *
 * Every field that decides money must carry, or the re-quote quietly changes
 * the plan:
 *   - gstPercentage / shippingCost: a re-quote used to drop the GST rate, so
 *     every vendor came back at 0%.
 *   - isAlternative / isDiscarded: left out, both fell to false and every
 *     option became a committed row — the item was over-allocated and the
 *     option's price and shipping landed in the total and the CEO check as if
 *     it had been chosen.
 *
 * Pure so the copy can be tested without a database.
 */
export function requoteAllocationCopy(
  a: VendorAllocation,
  quotationId: string,
): Prisma.VendorAllocationCreateManyInput {
  return {
    indentId: a.indentId,
    quotationId,
    indentItemId: a.indentItemId,
    vendorName: a.vendorName,
    vendorContact: a.vendorContact,
    url: a.url,
    allocatedQty: a.allocatedQty,
    unitPrice: a.unitPrice,
    total: a.total,
    gstPercentage: a.gstPercentage,
    shippingCost: a.shippingCost,
    currency: a.currency,
    unit: a.unit,
    notes: a.notes,
    isAlternative: a.isAlternative,
    isDiscarded: a.isDiscarded,
    quotedEtaDate: a.quotedEtaDate,
    quotedEtaHasTime: a.quotedEtaHasTime,
  };
}

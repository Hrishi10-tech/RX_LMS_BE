/**
 * Can customs clearance (documents, CHA delivery order, duty) be recorded on
 * this indent now?
 *
 * It was "only while the whole indent is IN_TRANSIT". An indent split across
 * vendors rolls up to IN_TRANSIT only when every vendor ships, so one vendor's
 * goods sitting at customs while another hadn't shipped (indent ORDERED), or
 * after another had already delivered (PARTIALLY_RECEIVED), could not have
 * their duty raised at all — the shipment waited at customs with no way to pay.
 * Now: the whole indent in transit, or any of its lines in transit / at customs.
 */
export function customsApplicable(status: string, lineStages: Array<string | null | undefined>): boolean {
  if (status === 'IN_TRANSIT') return true;
  if (status !== 'ORDERED' && status !== 'PARTIALLY_RECEIVED') return false;
  return lineStages.some((s) => s === 'IN_TRANSIT' || s === 'CUSTOMS');
}

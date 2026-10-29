// Wipe everything that accumulated during testing so the next run starts clean.
// KEEPS the structural / reference data: users, departments, projects, the
// inventory catalog (items + stock), vendors, companies, asset locations,
// custom field/column DEFINITIONS, vault + backup config, and settings.
//
// After the row wipe it ALSO restores any inventory item left with a stale
// `totalIssued > 0` (its issuing request was just deleted) back onto the shelf
// — stock += totalIssued, lifetime issue/return/dispose counters zeroed, and
// the computed status recomputed — so the catalog isn't left inconsistent.
//
// Serials (IND-/REQ-/BOM-/asset tags) auto-reset to 001: the serial generator
// derives the next number from the MAX existing row, so an empty table => 001.
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

// Mirror of common/config/thresholds.ts + utils/stock-status.util.ts so this
// standalone script needs no TS build step.
const LOW_STOCK_THRESHOLD = 10;
const computeStockStatus = (s) =>
  s === 0 ? 'OUT_OF_STOCK' : s < LOW_STOCK_THRESHOLD ? 'LOW_STOCK' : 'AVAILABLE';

// Delete child → parent. Each step is tolerant of a missing/renamed model so a
// single schema change can't abort the whole wipe.
const steps = [
  ['notifications', () => p.notification.deleteMany({})],
  ['approvalHistory', () => p.approvalHistory.deleteMany({})],

  // Communication
  ['callEvents', () => p.callEvent.deleteMany({})],
  ['messages', () => p.message.deleteMany({})],
  ['conversationMembers', () => p.conversationMember.deleteMany({})],
  ['conversations', () => p.conversation.deleteMany({})],

  // Fixed assets (depreciation, approvals, events, maintenance, custom values)
  ['depreciationEntries', () => p.depreciationEntry.deleteMany({})],
  ['fixedAssetMaintenance', () => p.fixedAssetMaintenance.deleteMany({})],
  ['fixedAssetEvents', () => p.fixedAssetEvent.deleteMany({})],
  ['fixedAssetApprovals', () => p.fixedAssetApproval.deleteMany({})],
  ['fixedAssetCustomFieldValues', () => p.fixedAssetCustomFieldValue.deleteMany({})],
  ['fixedAssets', () => p.fixedAsset.deleteMany({})],

  // Procurement: quotations + allocations + customs (children of indent)
  ['quotationItems', () => p.quotationItem.deleteMany({})],
  ['quotations', () => p.quotation.deleteMany({})],
  ['vendorAllocations', () => p.vendorAllocation.deleteMany({})],
  ['customsDutyPayments', () => p.customsDutyPayment.deleteMany({})],

  // Component requests + returns/extensions
  ['returnRecords', () => p.returnRecord.deleteMany({})],
  ['extensionRequests', () => p.extensionRequest.deleteMany({})],
  ['requestResponsiblePersons', () => p.requestResponsiblePerson.deleteMany({})],
  ['componentRequests', () => p.componentRequest.deleteMany({})],

  // Indents
  ['indentItems', () => p.indentItem.deleteMany({})],
  ['indentResponsiblePersons', () => p.indentResponsiblePerson.deleteMany({})],
  ['indentStatusLogs', () => p.indentStatusLog.deleteMany({})],
  ['indents', () => p.indent.deleteMany({})],

  // BOM lists
  ['bomListCustomItems', () => p.bomListCustomItem.deleteMany({})],
  ['bomListResponsiblePersons', () => p.bomListResponsiblePerson.deleteMany({})],
  ['bomListItems', () => p.bomListItem.deleteMany({})],
  ['bomListAuditEntries', () => p.bomListAuditEntry.deleteMany({})],
  ['bomLists', () => p.bomList.deleteMany({})],

  // Logs + misc test data
  ['inventoryEvents', () => p.inventoryEvent.deleteMany({})],
  ['uploadBatches', () => p.uploadBatch.deleteMany({})],
  ['feedback', () => p.feedback.deleteMany({})],
  ['subscriptions', () => p.subscription.deleteMany({})],
];

(async () => {
  const counts = {};
  for (const [name, fn] of steps) {
    try {
      counts[name] = (await fn()).count;
    } catch (e) {
      counts[name] = `SKIP (${e.code || e.message})`;
    }
  }
  console.log('Wiped:\n' + JSON.stringify(counts, null, 2));

  // Restore items orphaned by the request wipe (totalIssued > 0 with no
  // surviving request to explain it) back onto the shelf.
  const orphaned = await p.inventoryItem.findMany({
    where: { totalIssued: { gt: 0 } },
    select: { id: true, name: true, stock: true, totalIssued: true },
  });
  for (const i of orphaned) {
    const newStock = Number(i.stock) + Number(i.totalIssued);
    await p.inventoryItem.update({
      where: { id: i.id },
      data: { stock: newStock, totalIssued: 0, totalReturned: 0, totalDisposed: 0, status: computeStockStatus(newStock) },
    });
    console.log(`Restored ${i.name}: stock ${i.stock} -> ${newStock} (${computeStockStatus(newStock)}), issued counters zeroed`);
  }
  if (orphaned.length === 0) console.log('No orphaned stock to restore.');

  console.log('\nKept: users, departments, projects, inventory catalog, vendors, companies, asset locations, vault, settings.');
  console.log('Serials reset — next IND-/REQ-/BOM- starts at 001.');
  await p.$disconnect();
})().catch(async (e) => { console.error('FATAL', e.message); await p.$disconnect(); process.exit(1); });

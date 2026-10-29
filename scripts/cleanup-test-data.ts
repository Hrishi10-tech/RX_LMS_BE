/**
 * One-off cleanup script: wipes transactional + audit data while preserving
 * master data (users, departments, projects, inventory catalog, org structure,
 * category settings, vendor master).
 *
 * Use: `npx ts-node scripts/cleanup-test-data.ts`
 *
 * Safe to re-run — every deleteMany is idempotent. Ordered by FK dependency
 * (children before parents) so cascades don't fight us.
 *
 * INTENTIONALLY NOT TOUCHED:
 *   - User                      (accounts)
 *   - Department, Project       (org master)
 *   - InventoryItem             (catalog + current stock numbers stay)
 *   - InventoryItemProject      (catalog→project tags)
 *   - CategorySetting           (approval-gate config)
 *   - CustomColumn              (custom schema for inventory)
 *   - ManagerUser, AdminDepartment (org links)
 *   - VendorCode                (vendor master)
 *   - PlatformCredential, VaultConfig (system config)
 *   - FixedAssetCustomField     (schema; values cleared with the assets)
 */
import { PrismaClient } from '@prisma/client';

async function main() {
  const prisma = new PrismaClient();

  const counts: Record<string, number> = {};
  const wipe = async (label: string, fn: () => Promise<{ count: number }>) => {
    try {
      const { count } = await fn();
      counts[label] = count;
      console.log(`  ✓ ${label.padEnd(38)} ${count} rows`);
    } catch (e: any) {
      console.error(`  ✗ ${label.padEnd(38)} FAILED — ${e.message}`);
      throw e;
    }
  };

  console.log('\n=== Wiping transactional data ===\n');

  // --- BOM lists (deepest first) ---
  await wipe('BomListCustomItem',           () => prisma.bomListCustomItem.deleteMany());
  await wipe('BomListItem',                 () => prisma.bomListItem.deleteMany());
  await wipe('BomListResponsiblePerson',    () => prisma.bomListResponsiblePerson.deleteMany());

  // --- Approval history (depends on requests + indents) ---
  await wipe('ApprovalHistory',             () => prisma.approvalHistory.deleteMany());

  // --- Inventory events (depends on ComponentRequest + InventoryItem) ---
  await wipe('InventoryEvent',              () => prisma.inventoryEvent.deleteMany());

  // --- Component Requests + dependents ---
  await wipe('ExtensionRequest',            () => prisma.extensionRequest.deleteMany());
  await wipe('ReturnRecord',                () => prisma.returnRecord.deleteMany());
  await wipe('RequestResponsiblePerson',    () => prisma.requestResponsiblePerson.deleteMany());
  await wipe('ComponentRequest',            () => prisma.componentRequest.deleteMany());

  // --- Quotations + vendor allocations (depend on Indent) ---
  await wipe('QuotationItem',               () => prisma.quotationItem.deleteMany());
  await wipe('Quotation',                   () => prisma.quotation.deleteMany());
  await wipe('VendorAllocation',            () => prisma.vendorAllocation.deleteMany());
  await wipe('VendorEditHistory',           () => prisma.vendorEditHistory.deleteMany());

  // --- Indents + dependents ---
  await wipe('IndentStatusLog',             () => prisma.indentStatusLog.deleteMany());
  await wipe('IndentItem',                  () => prisma.indentItem.deleteMany());
  await wipe('IndentResponsiblePerson',     () => prisma.indentResponsiblePerson.deleteMany());
  await wipe('Indent',                      () => prisma.indent.deleteMany());

  // --- BomList parent (after children + requests + indents that reference it) ---
  await wipe('BomList',                     () => prisma.bomList.deleteMany());

  // --- Fixed assets + dependents ---
  await wipe('FixedAssetMaintenance',       () => prisma.fixedAssetMaintenance.deleteMany());
  await wipe('FixedAssetApproval',          () => prisma.fixedAssetApproval.deleteMany());
  await wipe('FixedAssetEvent',             () => prisma.fixedAssetEvent.deleteMany());
  await wipe('FixedAssetCustomFieldValue',  () => prisma.fixedAssetCustomFieldValue.deleteMany());
  await wipe('FixedAsset',                  () => prisma.fixedAsset.deleteMany());

  // --- Communication ---
  await wipe('Message',                     () => prisma.message.deleteMany());
  await wipe('ConversationMember',          () => prisma.conversationMember.deleteMany());
  await wipe('Conversation',                () => prisma.conversation.deleteMany());

  // --- Standalone ---
  await wipe('Notification',                () => prisma.notification.deleteMany());
  await wipe('Feedback',                    () => prisma.feedback.deleteMany());
  await wipe('UploadBatch',                 () => prisma.uploadBatch.deleteMany());
  await wipe('VendorForm',                  () => prisma.vendorForm.deleteMany());

  console.log('\n=== Reset complete ===');
  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  console.log(`Total rows deleted: ${total}\n`);

  console.log('=== Preserved (master data) ===');
  const masterCounts = await Promise.all([
    prisma.user.count().then(n => ['User', n]),
    prisma.department.count().then(n => ['Department', n]),
    prisma.project.count().then(n => ['Project', n]),
    prisma.inventoryItem.count().then(n => ['InventoryItem', n]),
    prisma.categorySetting.count().then(n => ['CategorySetting', n]),
    prisma.customColumn.count().then(n => ['CustomColumn', n]),
    prisma.managerUser.count().then(n => ['ManagerUser', n]),
    prisma.adminDepartment.count().then(n => ['AdminDepartment', n]),
    prisma.vendorCode.count().then(n => ['VendorCode', n]),
  ]);
  for (const [label, n] of masterCounts) {
    console.log(`  · ${String(label).padEnd(38)} ${n} rows`);
  }
  console.log('');

  await prisma.$disconnect();
}

main().catch((e) => {
  console.error('Cleanup failed:', e);
  process.exit(1);
});

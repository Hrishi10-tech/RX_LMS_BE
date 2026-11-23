import { ensureRoleHomeDepartments } from '../common/config/role-home-departments';
import { sharedStorage } from '../storage/stored-files';
import { copyLocalUploadsToBucket } from '../storage/storage-migration.service';
import { Injectable, InternalServerErrorException, NotFoundException, BadRequestException, Logger } from '@nestjs/common';
import { DepreciationService } from '../depreciation/depreciation.service';
import { PrismaClient, Prisma } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as os from 'os';
import { copyTreeNoSymlinks, unsafeTarEntries } from './safe-copy-tree.util';
import { compactBackupChunks, prepareBackupJson, prettyBackupChunks, writeChunks } from './backup-json.util';
import * as XLSX from 'xlsx';
import { spawn } from 'child_process';

/**
 * Single source of truth for which tables get backed up + restored.
 *
 * `table`  — Postgres-quoted name (PascalCase, matches the Prisma schema).
 * `model`  — Prisma Client property name (camelCase).
 * `tier`   — restore phase, ascending. Roots get inserted first, leaves
 *            last. Even with FK checks disabled during restore, this
 *            ordering means the *first* unique constraint to fire on
 *            duplicate-data bugs is a clear, debuggable one.
 *
 * Adding a new model to the schema = add one entry here. Drift between
 * what's dumped and what's restored has bitten us before (vault + BOMs
 * silently weren't backed up for months) — keeping it in one place
 * makes drift a compile-time concern, not a "discover during
 * disaster-recovery" concern.
 *
 * DELIBERATELY NOT BACKED UP — every one of these is a decision, and the
 * drift test in database-manager.tables.spec.ts holds the list, so adding a
 * model to the schema and forgetting it here fails the build rather than
 * going unnoticed until a restore:
 *
 *   BackupConfig        singleton settings row, not user data. Restoring it
 *                       would clobber the destination pointer of whatever
 *                       environment is doing the restore.
 *   PasswordResetToken  short-lived secrets. Restoring them would revive
 *                       reset links that should have died with the snapshot.
 *   RevokedToken        a denylist of JWTs that expired long ago. Carrying it
 *                       across a restore protects nothing and grows forever.
 *   PushSubscription    browser endpoints bound to one deployment's VAPID
 *                       keys. Restored elsewhere they are dead addresses that
 *                       the notifier retries against.
 *   FcmToken            phone app install tokens bound to one deployment's
 *                       Firebase project; same reasoning as PushSubscription.
 *
 * Everything else belongs in the list above. It is not a judgement call about
 * importance: the restore TRUNCATEs ... CASCADE, so any table with a foreign
 * key into a backed-up one is emptied whether or not it was dumped. Leaving a
 * model out does not mean "preserved untouched", it means "deleted". That is
 * how payment receipts, customs duty payments, vendor orders, app settings,
 * notes and asset intakes were being destroyed by a backup-then-restore that
 * reported success — verified by doing exactly that and watching the row
 * counts go to zero.
 */
const BACKUP_TABLES: ReadonlyArray<{ table: string; model: string; tier: number }> = [
  // ---- Tier 0: roots (no FK dependencies on anything else here) ----
  { table: 'Company',                    model: 'company',                    tier: 0 },
  { table: 'Department',                 model: 'department',                 tier: 0 }, // self-ref handled in restore
  { table: 'AssetLocation',              model: 'assetLocation',              tier: 0 },
  { table: 'CategorySetting',            model: 'categorySetting',            tier: 0 },
  { table: 'CategoryDepreciationDefault', model: 'categoryDepreciationDefault', tier: 0 },
  { table: 'VaultConfig',                model: 'vaultConfig',                tier: 0 },
  { table: 'FxRateSnapshot',             model: 'fxRateSnapshot',             tier: 0 },

  // Join rows tagging a room with the departments that mainly use it.
  // Tier 1 because it needs both Department and AssetLocation to exist.
  // Without this entry a backup silently loses every lab tag on restore.
  { table: 'AssetLocationDepartment',    model: 'assetLocationDepartment',    tier: 1 },

  // ---- Tier 1: users + things keyed by department only ----
  { table: 'User',                       model: 'user',                       tier: 1 },

  // ---- Tier 2: things keyed by user + department ----
  { table: 'AdminDepartment',            model: 'adminDepartment',            tier: 2 },
  { table: 'ManagerUser',                model: 'managerUser',                tier: 2 },
  { table: 'Project',                    model: 'project',                    tier: 2 },
  { table: 'Subscription',               model: 'subscription',               tier: 2 },
  { table: 'VendorCode',                 model: 'vendorCode',                 tier: 2 },
  { table: 'VendorForm',                 model: 'vendorForm',                 tier: 2 },
  { table: 'FixedAssetCustomField',      model: 'fixedAssetCustomField',      tier: 2 },
  { table: 'CustomColumn',               model: 'customColumn',               tier: 2 },
  { table: 'PlatformCredential',         model: 'platformCredential',         tier: 2 },
  { table: 'AppSetting',                 model: 'appSetting',                 tier: 2 },
  { table: 'Note',                       model: 'note',                       tier: 2 },
  { table: 'DepreciationConfig',         model: 'depreciationConfig',         tier: 2 },
  { table: 'DatabaseSnapshotAudit',      model: 'databaseSnapshotAudit',      tier: 2 },
  // Backed up rather than excluded. A restore is what you reach for when
  // something has gone wrong, and the record of what has been failing is
  // evidence for that same investigation — dropping it at exactly that moment
  // is the wrong trade. Rows are grouped by fingerprint, so the table stays
  // small however noisy the week was.
  { table: 'ErrorLog',                   model: 'errorLog',                   tier: 2 },

  // ---- Tier 3: catalog ----
  { table: 'InventoryItem',              model: 'inventoryItem',              tier: 3 },
  { table: 'FixedAsset',                 model: 'fixedAsset',                 tier: 3 },

  // ---- Tier 4: catalog cross-refs + transactional headers ----
  { table: 'InventoryItemProject',       model: 'inventoryItemProject',       tier: 4 },
  { table: 'CustomColumnValue',          model: 'customColumnValue',          tier: 4 },
  { table: 'FixedAssetCustomFieldValue', model: 'fixedAssetCustomFieldValue', tier: 4 },
  { table: 'FixedAssetEvent',            model: 'fixedAssetEvent',            tier: 4 },
  { table: 'FixedAssetMaintenance',      model: 'fixedAssetMaintenance',      tier: 4 },
  { table: 'FixedAssetApproval',         model: 'fixedAssetApproval',         tier: 4 },
  { table: 'DepreciationEntry',          model: 'depreciationEntry',          tier: 4 },
  { table: 'InventoryEvent',             model: 'inventoryEvent',             tier: 4 },
  { table: 'UploadBatch',                model: 'uploadBatch',                tier: 4 },
  { table: 'VendorEditHistory',          model: 'vendorEditHistory',          tier: 4 },
  { table: 'Indent',                     model: 'indent',                     tier: 4 },
  { table: 'BomList',                    model: 'bomList',                    tier: 4 },
  { table: 'ComponentRequest',           model: 'componentRequest',           tier: 4 },
  { table: 'Conversation',               model: 'conversation',               tier: 4 },

  // ---- Tier 5: line items / children of tier-4 headers ----
  { table: 'IndentItem',                 model: 'indentItem',                 tier: 5 },
  { table: 'IndentStatusLog',            model: 'indentStatusLog',            tier: 5 },
  { table: 'IndentResponsiblePerson',    model: 'indentResponsiblePerson',    tier: 5 },
  { table: 'Quotation',                  model: 'quotation',                  tier: 5 },
  { table: 'BomListItem',                model: 'bomListItem',                tier: 5 },
  { table: 'BomListCustomItem',          model: 'bomListCustomItem',          tier: 5 },
  { table: 'BomListResponsiblePerson',   model: 'bomListResponsiblePerson',   tier: 5 },
  { table: 'BomListAuditEntry',          model: 'bomListAuditEntry',          tier: 5 },
  { table: 'RequestResponsiblePerson',   model: 'requestResponsiblePerson',   tier: 5 },
  { table: 'ReturnRecord',               model: 'returnRecord',               tier: 5 },
  { table: 'ExtensionRequest',           model: 'extensionRequest',           tier: 5 },
  { table: 'ApprovalHistory',            model: 'approvalHistory',            tier: 5 },
  { table: 'ConversationMember',         model: 'conversationMember',         tier: 5 },
  { table: 'Message',                    model: 'message',                    tier: 5 },
  { table: 'Notification',               model: 'notification',               tier: 5 },
  { table: 'Feedback',                   model: 'feedback',                   tier: 5 },

  // ---- Tier 6: grandchildren of tier-5 headers ----
  { table: 'QuotationItem',              model: 'quotationItem',              tier: 6 },
  { table: 'VendorAllocation',           model: 'vendorAllocation',           tier: 6 },
  { table: 'VendorOrder',                model: 'vendorOrder',                tier: 6 },
  { table: 'CustomsDutyPayment',         model: 'customsDutyPayment',         tier: 6 },
  { table: 'AssetIntake',                model: 'assetIntake',                tier: 6 },
  { table: 'BomListVersionSnapshot',     model: 'bomListVersionSnapshot',     tier: 6 },

  // ---- Tier 7: children of tier-6 rows ----
  // PaymentReceipt points at VendorOrder as well as Indent, so it has to
  // land after it.
  { table: 'PaymentReceipt',             model: 'paymentReceipt',             tier: 7 },
];

// Convenience structures derived from BACKUP_TABLES — built once at
// module-load time so the hot paths (gather, restore) just iterate.
const TABLES_BY_TIER_ASC: typeof BACKUP_TABLES =
  [...BACKUP_TABLES].sort((a, b) => a.tier - b.tier);
const TABLES_BY_TIER_DESC: typeof BACKUP_TABLES =
  [...BACKUP_TABLES].sort((a, b) => b.tier - a.tier);

/**
 * v3.0 backup shape — what gets written to disk + uploaded off-site.
 *
 * `_meta.contentSha256` is the SHA-256 of `JSON.stringify(data)`. On
 * restore we recompute + compare, so a corrupted blob fails loudly
 * instead of silently importing partial garbage.
 *
 * `data` is a flat map keyed by Prisma model name — easier to extend
 * than a nested {superAdmin, inventory, ...} structure. The v2.0
 * structured shape is preserved on read so existing backups keep
 * restoring cleanly.
 *
 * `sequences` captures every Postgres sequence's `last_value` /
 * `is_called` so human-readable codes (BOM-005, IND-012) don't
 * collide post-restore.
 */
interface BackupV3 {
  _meta: {
    version: '3.0';
    timestamp: string;
    performedBy: string;
    contentSha256: string;
    tableCount: number;
    rowCount: number;
  };
  data: Record<string, any[]>;
  sequences: Array<{ name: string; lastValue: string; isCalled: boolean }>;
}

@Injectable()
export class DatabaseManagerService {
  private readonly logger = new Logger(DatabaseManagerService.name);
  private readonly backupDir = path.join(process.cwd(), 'backups');

  constructor(
    private prisma: PrismaClient,
    private readonly depreciation: DepreciationService,
  ) {
    if (!fs.existsSync(this.backupDir)) {
      fs.mkdirSync(this.backupDir, { recursive: true });
    }
  }

  /**
   * How many of each kind of backup file to keep on local disk.
   *
   * GitHub and S3 destinations have had a retention sweep since they were
   * written. The LOCAL directory never did, and the hourly cron writes to it
   * whether or not an off-site destination is configured — so it only ever
   * grew. The sandbox had 543 files and 152 MB in it when this was noticed,
   * from a few weeks of testing; production runs the same job every hour.
   *
   * That matters more than untidiness. The container's disk is finite, and a
   * directory that fills it takes the app down with it — while the thing
   * doing the filling is the backup system, which is supposed to be the
   * safety net.
   *
   * Per KIND rather than overall, because the kinds are not interchangeable:
   * keeping thirty readable spreadsheets is no use if it pushed out the last
   * full archive. Generous enough that nobody loses a backup they would
   * plausibly reach for — a month of dailies, or a day of hourlies.
   */
  private static readonly LOCAL_RETENTION_PER_KIND = 30;

  /**
   * Delete the oldest local backups beyond the retention limit.
   *
   * Matched on the exact prefixes this service writes, never a blanket sweep
   * of the directory: an operator may have copied something in there by hand,
   * and a cleanup that eats files it did not create is worse than no cleanup.
   * Ordered by the timestamp IN THE NAME rather than mtime, because a restore
   * reads these files and that would otherwise make the oldest look newest.
   *
   * Best-effort and never throws: failing to prune must not fail the backup
   * that just succeeded.
   */
  private pruneLocalBackups(): { removed: number; freedBytes: number } {
    const KINDS = ['db_backup_', 'db_readable_structured_', 'db_readable_', 'db_upload_', 'full_backup_', 'full_upload_'];
    let removed = 0;
    let freedBytes = 0;
    try {
      const all = fs.readdirSync(this.backupDir);
      for (const prefix of KINDS) {
        const mine = all
          .filter((f) => f.startsWith(prefix))
          // `db_readable_structured_` also starts with `db_readable_`, so the
          // longer prefix must claim its files first or they get counted twice
          // and pruned twice as fast as intended.
          .filter((f) => KINDS.filter((k) => f.startsWith(k)).sort((a, b) => b.length - a.length)[0] === prefix)
          .sort()                       // ISO timestamps sort lexicographically
          .reverse();                   // newest first
        for (const stale of mine.slice(DatabaseManagerService.LOCAL_RETENTION_PER_KIND)) {
          const full = path.join(this.backupDir, stale);
          try {
            freedBytes += fs.statSync(full).size;
            fs.unlinkSync(full);
            removed += 1;
          } catch {
            /* a file that vanished under us needs no further attention */
          }
        }
      }
      if (removed > 0) {
        this.logger.log(
          `Local backup retention: removed ${removed} file(s), freed ${(freedBytes / 1048576).toFixed(1)} MB ` +
          `(keeping the newest ${DatabaseManagerService.LOCAL_RETENTION_PER_KIND} of each kind).`,
        );
      }
    } catch (e: any) {
      this.logger.warn(`Local backup retention sweep failed (non-fatal): ${e?.message || e}`);
    }
    return { removed, freedBytes };
  }

  // ---------------------------------------------------------------------------
  // gather: pulls EVERY backed-up table from Prisma into a single map.
  // ---------------------------------------------------------------------------
  // Chunked parallel — Prisma's default pool is ~17 connections so
  // firing all 50 findMany()s at once queues most of them behind the
  // pool, gaining nothing. Batches of 10 keep the pool saturated
  // without contention; on a typical lab DB this completes in well
  // under a second.
  // ---------------------------------------------------------------------------
  private async gatherAllData(): Promise<{ data: Record<string, any[]>; rowCount: number }> {
    const CHUNK = 10;
    const data: Record<string, any[]> = {};
    let rowCount = 0;
    for (let i = 0; i < BACKUP_TABLES.length; i += CHUNK) {
      const chunk = BACKUP_TABLES.slice(i, i + CHUNK);
      const batch = await Promise.all(
        chunk.map(async (t) => {
          const rows = await this.readTableInPages(t.table, t.model);
          return [t.model, rows] as const;
        }),
      );
      for (const [model, rows] of batch) {
        data[model] = rows;
        rowCount += rows.length;
      }
    }
    return { data, rowCount };
  }

  /** Rows per read when a table is paged; see readTableInPages. */
  private static readonly BACKUP_PAGE_SIZE = 5000;

  /**
   * One table's rows, read 5,000 at a time.
   *
   * A single findMany() of a 100k-row table makes Prisma hold the whole query
   * response and the parsed rows at once; paging keeps that transient to one
   * page. The rows still all end up in memory (the file is written from them),
   * so this lowers the peak rather than removing it.
   *
   * Paged by keyset on `id` (`id > last id seen`, ordered by id), not by
   * Prisma's `cursor`: a cursor row deleted between two pages makes Prisma
   * return an empty page, which would end the loop early and silently cut the
   * table short. A keyset needs nothing from the previous row but its id.
   *
   * Before, rows came back in whatever order Postgres stored them; now they are
   * in id order. Restore does not depend on row order (it inserts each table
   * with FK checks off, and Department sorts itself into roots and children),
   * so only the order inside each table's array changes, never what is in it.
   *
   * A model with no single `id` column (a join table keyed on two ids) is read
   * in one go, as before; those are the small tables.
   *
   * The `where` never mentions deletedAt, so the soft-delete middleware filters
   * exactly as it did for the plain findMany().
   */
  private async readTableInPages(table: string, model: string): Promise<any[]> {
    const delegate = (this.prisma as any)[model];
    const fields = Prisma.dmmf.datamodel.models.find((m) => m.name === table)?.fields ?? [];
    if (!fields.some((f) => f.name === 'id' && f.isId)) return delegate.findMany();

    const size = DatabaseManagerService.BACKUP_PAGE_SIZE;
    const rows: any[] = [];
    let lastId: string | undefined;
    for (;;) {
      const page: any[] = await delegate.findMany({
        ...(lastId !== undefined ? { where: { id: { gt: lastId } } } : {}),
        orderBy: { id: 'asc' },
        take: size,
      });
      for (const r of page) rows.push(r);
      if (page.length < size) break;
      lastId = page[page.length - 1].id;
    }
    return rows;
  }

  /**
   * Snapshot every sequence in the public schema. Postgres sequences
   * back `SERIAL`/`BIGSERIAL` columns and any explicit `CREATE SEQUENCE`.
   * Code-generated human-readable codes (BOM-005 etc.) currently use
   * MAX(id)+1 lookups rather than sequences, but we dump anyway —
   * cheap insurance against future schema additions.
   *
   * Note: `pg_sequences` exposes `last_value` only — `is_called` lives
   * on the underlying sequence relation (an earlier version of this
   * query tried to select it from the view and silently broke EVERY
   * cron backup with "column is_called does not exist"). We assume
   * `is_called = true` on restore, which is correct for any sequence
   * that has been touched at least once. Untouched sequences
   * (`last_value IS NULL`) are filtered out — nothing to restore.
   */
  private async snapshotSequences(): Promise<BackupV3['sequences']> {
    const rows = await this.prisma.$queryRawUnsafe<Array<{ schemaname: string; sequencename: string; last_value: string | null }>>(
      `SELECT schemaname, sequencename, last_value::text AS last_value
       FROM pg_sequences
       WHERE schemaname = 'public'
         AND last_value IS NOT NULL`,
    );
    return rows.map((r) => ({
      name: `"${r.schemaname}"."${r.sequencename}"`,
      lastValue: r.last_value!,
      isCalled: true,
    }));
  }

  // ---------------------------------------------------------------------------
  // createBackup: writes the compact JSON + a pretty-printed copy.
  // ---------------------------------------------------------------------------
  // The compact file is what restore consumes. The pretty copy exists
  // so an operator with a text editor can eyeball the data without
  // installing tooling. Both files have IDENTICAL content — only the
  // formatting differs.
  // ---------------------------------------------------------------------------
  async createBackup(performedBy: string) {
    try {
      const { data, rowCount } = await this.gatherAllData();
      const sequences = await this.snapshotSequences();

      const timestampString = new Date().toISOString();
      const filenameTimestamp = timestampString.replace(/[:.]/g, '-');

      // Stringify each table once; the same pieces give the content hash and
      // the compact file. The bytes written are exactly JSON.stringify(v3) and
      // JSON.stringify(v3, null, 2), as before — see backup-json.util.ts.
      const parts = prepareBackupJson(data, sequences);

      const meta: BackupV3['_meta'] = {
        version: '3.0',
        timestamp: timestampString,
        performedBy,
        contentSha256: parts.contentSha256,
        tableCount: BACKUP_TABLES.length,
        rowCount,
      };

      // 1. Compact, restore-target file.
      const flatFilename = `db_backup_${filenameTimestamp}.json`;
      const flatFilePath = path.join(this.backupDir, flatFilename);
      writeChunks(flatFilePath, compactBackupChunks(meta, parts));

      // 2. Pretty-printed copy for humans.
      const readableFilename = `db_readable_structured_${filenameTimestamp}.json`;
      const readableFilePath = path.join(this.backupDir, readableFilename);
      writeChunks(readableFilePath, prettyBackupChunks(meta, data, sequences));

      // Written, so now drop whatever has aged out. After the write, never
      // before: a prune that ran first could delete the last good backup and
      // then fail to produce a new one.
      this.pruneLocalBackups();

      return {
        success: true,
        filename: flatFilename,
        sizeBytes: fs.statSync(flatFilePath).size,
        tableCount: BACKUP_TABLES.length,
        rowCount,
        message: `Backup created — ${BACKUP_TABLES.length} tables, ${rowCount} rows.`,
      };
    } catch (error: any) {
      this.logger.error(`Backup failed: ${error?.message || error}`);
      throw new InternalServerErrorException('Failed to generate database backup');
    }
  }

  /**
   * Snapshots, newest first, one page at a time.
   *
   * This used to stat() every file in the directory on every request and return
   * the lot. Snapshots only ever accumulate — every manual backup, every
   * scheduled one, and two more each time somebody runs a wipe — so both the
   * syscall count and the payload grew without limit, and the panel rendered a
   * row for each. That is fine at thirty and unusable at three thousand.
   *
   * Ordering comes from the ISO timestamp already in the filename
   * (db_backup_2026-09-18T09-33-03-100Z.json), so the common case needs no
   * filesystem call at all. Files without one — a hand-placed v1-for-v2.json —
   * fall back to stat, and sort last among equals rather than being dropped.
   * Only the returned page is stat()ed for its size.
   */
  getBackups(opts: { take?: number; skip?: number } = {}) {
    try {
      const take = Math.min(Math.max(Number(opts.take) || 20, 1), 100);
      const skip = Math.max(Number(opts.skip) || 0, 0);

      const named = fs.readdirSync(this.backupDir)
        .filter(f => f.endsWith('.json') || f.endsWith('.sql') || f.endsWith('.xlsx') || f.endsWith('.tar.gz'))
        .map(filename => {
          // 2026-09-18T09-33-03-100Z → a sortable key, without touching the disk.
          const m = filename.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)/);
          return { filename, key: m ? m[1] : null };
        });

      // Only the strays need a stat to be placed correctly.
      const withKeys = named.map(f => {
        if (f.key) return { filename: f.filename, sortKey: f.key };
        try {
          const st = fs.statSync(path.join(this.backupDir, f.filename));
          return { filename: f.filename, sortKey: st.birthtime.toISOString().replace(/[:.]/g, '-') };
        } catch {
          return { filename: f.filename, sortKey: '' };
        }
      });
      withKeys.sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));

      const total = withKeys.length;
      const items = withKeys.slice(skip, skip + take).map(({ filename }) => {
        let sizeBytes = 0;
        let createdAt = new Date(0);
        try {
          const st = fs.statSync(path.join(this.backupDir, filename));
          sizeBytes = st.size;
          createdAt = st.birthtime;
        } catch { /* vanished between listing and stat — report it as empty rather than failing the page */ }
        return { filename, sizeBytes, createdAt };
      });

      return { items, total };
    } catch {
      return { items: [], total: 0 };
    }
  }

  getBackupFilePath(filename: string): string {
    const safeFilename = path.basename(filename); // Prevent path traversal
    return path.join(this.backupDir, safeFilename);
  }

  /**
   * Delete a snapshot — BOTH halves of it.
   *
   * `createBackup` writes one snapshot as two files: the compact
   * `db_backup_<ts>.json` and the pretty-printed `db_readable_structured_<ts>.json`.
   * They share a timestamp and carry identical content. Deleting only the
   * named one left its twin on disk forever, with nothing in the UI hinting
   * that a second file was ever involved, so the folder silently filled with
   * half-snapshots: on this instance, 84 readable copies whose compact twin
   * had been deleted one at a time.
   *
   * One snapshot is one thing to an operator, so removing it removes both.
   * `db_upload_` files have no twin and are unaffected.
   */
  async deleteBackup(filename: string, performedBy?: { id: string; name?: string }) {
    const primary = path.basename(filename);
    const ts = primary.startsWith('db_backup_')
      ? primary.replace(/^db_backup_/, '').replace(/\.json$/, '')
      : primary.startsWith('db_readable_structured_')
        ? primary.replace(/^db_readable_structured_/, '').replace(/\.json$/, '')
        : null;

    const targets = ts
      ? [`db_backup_${ts}.json`, `db_readable_structured_${ts}.json`]
      : [primary];

    const deleted: string[] = [];
    // Size is read BEFORE the unlink — afterwards there is nothing left to
    // measure, and "how much was lost" is half of what the history is for.
    let sizeBytes = 0;
    for (const name of targets) {
      const filePath = this.getBackupFilePath(name);
      if (fs.existsSync(filePath)) {
        try { sizeBytes += fs.statSync(filePath).size; } catch { /* size is nice to have, the delete is not optional */ }
        fs.unlinkSync(filePath);
        deleted.push(name);
      }
    }

    if (deleted.length === 0) return { success: false, message: 'Backup not found' };

    // One audit row per operator action, not per file on disk: deleting
    // "db_backup_X" also removes its readable twin, but the operator removed
    // one snapshot and that is what the history should say.
    //
    // Best-effort. A failure to write the record must not make the caller
    // think the file survived — it is already gone by this point, and
    // reporting failure would be a lie that invites a second delete.
    try {
      await this.prisma.databaseSnapshotAudit.create({
        data: {
          filename: primary,
          action: 'DELETED',
          sizeBytes: sizeBytes || null,
          performedById: performedBy?.id ?? null,
          performedByName: performedBy?.name ?? null,
        },
      });
    } catch (e) {
      this.logger.error(`Snapshot ${primary} was deleted but the audit row failed: ${(e as any)?.message || e}`);
    }

    return { success: true, deleted };
  }

  /**
   * The snapshot history, newest first.
   *
   * Capped rather than paginated: this is a short operational log read by one
   * role on one page, and an unbounded read of an append-only table is the
   * thing that quietly becomes a problem years later.
   */
  /**
   * Paged, because this log only ever grows and nothing prunes it by design.
   *
   * It used to return the newest 100 as a bare array with no total, so the
   * panel rendered one unbounded scroll and simply stopped at an arbitrary
   * cut-off — with nothing on screen saying older entries existed. A single
   * clean-out can add a hundred rows in a minute (one did), which is exactly
   * when an operator needs to look back past the first screenful.
   *
   * Returns `{ items, total }` to match every other paged list in the app and
   * the useServerPagination hook on the client.
   */
  async listSnapshotAudit(take = 100, skip = 0) {
    const safeTake = Math.min(Math.max(take, 1), 500);
    const safeSkip = Math.max(skip, 0);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.databaseSnapshotAudit.findMany({
        orderBy: { createdAt: 'desc' },
        take: safeTake,
        skip: safeSkip,
        select: {
          id: true, filename: true, action: true, sizeBytes: true,
          performedByName: true, createdAt: true,
          performedBy: { select: { id: true, name: true } },
        },
      }),
      this.prisma.databaseSnapshotAudit.count(),
    ]);
    return { items, total };
  }

  // ---------------------------------------------------------------------------
  // createFullArchive: bundles JSON + uploads/ into a tar.gz for off-site.
  // ---------------------------------------------------------------------------
  // The off-site backup pipeline (GitHub / S3) consumes this single file.
  // Why tar instead of zip: tar is installed by default on every Linux
  // container — no extra npm dep needed. Spawned via child_process with
  // an array of args (no shell), so weird filenames can't inject.
  // ---------------------------------------------------------------------------
  async createFullArchive(performedBy: string): Promise<{ filename: string; absolutePath: string; sizeBytes: number }> {
    const dbBackup = await this.createBackup(performedBy);
    if (!dbBackup.success) {
      throw new InternalServerErrorException('Failed to generate DB backup before archive');
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveName = `full_backup_${timestamp}.tar.gz`;
    const archivePath = path.join(this.backupDir, archiveName);

    const repoRoot = process.cwd();
    const uploadsDir = path.join(repoRoot, 'uploads');
    // In S3 mode the uploaded files live in the bucket, so the server's own
    // uploads/ folder is not theirs to back up — and packing it is what broke
    // every backup in production (26 Oct): the folder is a mounted disk, a
    // mounted disk carries a root-only `lost+found`, tar could not read it, and
    // exited 2. Every off-site backup and every "Full Backup" click failed.
    const hasUploads = sharedStorage().name !== 's3' && fs.existsSync(uploadsDir);

    // `lost+found` is the filesystem's, never an upload, and unreadable to the
    // app — skipped for local storage on a mounted disk, for the same reason.
    const args: string[] = ['--exclude=lost+found', '-czf', archivePath];
    args.push('-C', path.dirname(this.getBackupFilePath(dbBackup.filename!)));
    args.push(path.basename(dbBackup.filename!));
    // Match the structured/pretty file by timestamp.
    const matchTs = dbBackup.filename!.replace(/^db_backup_/, '').replace(/\.json$/, '');
    const structuredCandidate = `db_readable_structured_${matchTs}.json`;
    if (fs.existsSync(path.join(this.backupDir, structuredCandidate))) {
      args.push(structuredCandidate);
    }
    if (hasUploads) {
      args.push('-C', repoRoot, 'uploads');
    }

    try {
      await new Promise<void>((resolve, reject) => {
        const proc = spawn('tar', args, { cwd: repoRoot });
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr += d.toString(); });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`tar failed (exit ${code}): ${stderr.trim()}`));
        });
      });
    } catch (e) {
      // A failed tar still leaves a half-written file behind, which then sat in
      // the snapshot list looking like a backup. Remove it.
      fs.rmSync(archivePath, { force: true });
      throw e;
    }

    this.pruneLocalBackups();

    return {
      filename: archiveName,
      absolutePath: archivePath,
      sizeBytes: fs.statSync(archivePath).size,
    };
  }

  // ---------------------------------------------------------------------------
  // createExcelBackup: same data as createBackup, one sheet per table.
  // ---------------------------------------------------------------------------
  // Iterates BACKUP_TABLES so this can't drift from the JSON dump again
  // (it had drifted historically — JSON dumped 27 tables, Excel dumped 29).
  // ---------------------------------------------------------------------------
  async createExcelBackup(_performedBy: string) {
    try {
      const { data } = await this.gatherAllData();

      const formatDate = (val: any): string => {
        if (!val) return '';
        const d = new Date(val);
        if (isNaN(d.getTime())) return String(val);
        return d.toLocaleString('en-IN', { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
      };

      const formatRows = (rows: any[], excludeFields: string[] = []): any[] => {
        return rows.map(row => {
          const formatted: any = {};
          for (const [key, value] of Object.entries(row)) {
            if (excludeFields.includes(key)) continue;
            if (value instanceof Date) {
              formatted[key] = formatDate(value);
            } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
              formatted[key] = formatDate(value);
            } else if (Array.isArray(value)) {
              formatted[key] = value.join(', ');
            } else if (typeof value === 'object' && value !== null) {
              formatted[key] = JSON.stringify(value);
            } else {
              formatted[key] = value;
            }
          }
          return formatted;
        });
      };

      // Fields to strip from each table in the Excel export — secrets
      // that shouldn't sit on a shared drive in plaintext. The JSON
      // restore-target keeps them (encrypted at rest already).
      const excludeMap: Record<string, string[]> = {
        user: ['password'],
        platformCredential: ['encryptedPassword', 'iv', 'authTag'],
        vaultConfig: ['masterKeyHash'],
      };

      const wb = XLSX.utils.book_new();
      for (const t of BACKUP_TABLES) {
        const rows = data[t.model] || [];
        const formatted = formatRows(rows, excludeMap[t.model] || []);
        // An empty table must still get a sheet (one-sheet-per-table is the
        // anti-drift invariant above) — but json_to_sheet([]) yields a sheet
        // with the degenerate range "A1:A0", which XLSX.writeFile rejects
        // ("Bad range A1:A0"), failing the WHOLE workbook. Give empties a
        // valid one-cell placeholder sheet instead.
        const ws = formatted.length > 0
          ? XLSX.utils.json_to_sheet(formatted)
          : XLSX.utils.aoa_to_sheet([['(no rows)']]);
        // Excel limits sheet names to 31 chars. Truncate consistently.
        XLSX.utils.book_append_sheet(wb, ws, t.table.substring(0, 31));
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `db_readable_${timestamp}.xlsx`;
      const filePath = path.join(this.backupDir, filename);
      XLSX.writeFile(wb, filePath);

      return {
        success: true,
        filename,
        sizeBytes: fs.statSync(filePath).size,
        message: 'Excel backup created successfully.',
      };
    } catch (error: any) {
      this.logger.error(`Excel backup failed: ${error?.message || error}`);
      throw new InternalServerErrorException('Failed to generate Excel backup');
    }
  }

  // ---------------------------------------------------------------------------
  // restoreFromBackup: wipes everything, then re-inserts from JSON.
  // ---------------------------------------------------------------------------
  // Strategy:
  //   1. Parse + version-detect + (v3 only) verify SHA-256 integrity hash.
  //   2. Normalise the data into a flat { model: rows[] } map regardless
  //      of which version we read.
  //   3. Inside ONE transaction:
  //        a. SET LOCAL session_replication_role = replica  — disables FK
  //           checks for the connection so we can insert in any order
  //           without worrying about which row references which other
  //           row. Auto-reverts on commit/rollback (because LOCAL).
  //        b. TRUNCATE all backed-up tables in reverse-tier order with
  //           CASCADE — cleans out related leaves we don't track.
  //        c. createMany per table in forward-tier order.
  //        d. setval() each sequence so future codes don't collide.
  //   4. Return per-table counts so the UI can show "X rows restored".
  // ---------------------------------------------------------------------------
  /**
   * Accept a snapshot uploaded from a browser and place it in the backups
   * folder, where restoreFromBackup can find it.
   *
   * Restore could only ever read files that were ALREADY on the server's disk,
   * which quietly made it useless to the people who need it most. An operator
   * whose only access is the web UI — no shell on the box, which is the normal
   * case for a hosted deployment — could download a snapshot but had no way to
   * put one back. The documented "restore from Server Snapshots" only worked
   * for snapshots the server itself had taken, so a backup taken before a
   * migration, or on another machine, was a file nobody could use.
   *
   * Validated before it is written, not after: a blob that is not a v3-shaped
   * backup is rejected at the door rather than sitting in the folder looking
   * restorable. The name is generated here too — an uploaded filename is
   * attacker-controlled, and this one lands on disk.
   */
  async saveUploadedBackup(buf: Buffer, originalName: string) {
    // A full archive goes in whole — it is a tarball, not JSON, and what is
    // inside it is validated when it is unpacked for the restore.
    if (originalName.toLowerCase().endsWith('.tar.gz')) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archiveName = `full_upload_${stamp}.tar.gz`;
      fs.writeFileSync(path.join(this.backupDir, archiveName), buf);
      this.logger.warn(`Full archive uploaded as ${archiveName} (from "${originalName}", ${buf.length} bytes)`);
      return {
        success: true,
        filename: archiveName,
        isArchive: true,
        sizeBytes: buf.length,
        message: `Uploaded as "${archiveName}" — a full backup (database + uploaded files). Restore it from the list when you are ready.`,
      };
    }

    if (buf.length === 0) throw new BadRequestException('That file is empty.');

    let parsed: any;
    try {
      parsed = JSON.parse(buf.toString('utf-8'));
    } catch {
      throw new BadRequestException('That file is not valid JSON. Upload the .json snapshot, not the Excel export.');
    }
    if (!parsed?._meta?.version || !parsed?.data || typeof parsed.data !== 'object') {
      throw new BadRequestException(
        'That JSON is not a database snapshot (no _meta.version / data). Use a file produced by Create Backup or downloaded from Server Snapshots.',
      );
    }
    const tables = Object.keys(parsed.data).filter((k) => Array.isArray(parsed.data[k]));
    const rowCount = tables.reduce((n, k) => n + parsed.data[k].length, 0);
    if (rowCount === 0) {
      throw new BadRequestException('That snapshot contains no rows — refusing it rather than letting it overwrite live data with nothing.');
    }

    // Our own name, not theirs. Keeps the uploaded-vs-server-taken distinction
    // visible in the list, and makes path traversal impossible by construction.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `db_upload_${stamp}.json`;
    const dest = path.join(this.backupDir, filename);
    fs.writeFileSync(dest, buf);
    this.logger.warn(`Snapshot uploaded as ${filename} (from "${originalName}", ${tables.length} tables, ${rowCount} rows)`);

    return {
      success: true,
      filename,
      version: String(parsed._meta.version),
      tableCount: tables.length,
      rowCount,
      takenAt: parsed._meta.timestamp ?? null,
      message: `Uploaded as "${filename}" — ${rowCount} rows across ${tables.length} tables. Restore it from the list when you are ready.`,
    };
  }

  /**
   * Restore a full archive — the database AND the files it refers to.
   *
   * A JSON snapshot carries rows, not bytes. Every payment receipt, vendor
   * form and asset photo lives on disk under `uploads/`, and the database only
   * holds the path to it. Restoring the JSON alone onto a fresh container
   * therefore produces a database full of references to files that are not
   * there — the receipt row exists, the receipt does not, and nothing says so
   * until somebody clicks it.
   *
   * This is the same shape as the off-site restore (which has always carried
   * uploads) with the download and decryption removed: untar into a staging
   * directory, lay the uploads down, then hand the JSON to the ordinary
   * restore engine so there is exactly one implementation of the risky part.
   *
   * Uploads are copied BEFORE the database restore on purpose. The database
   * step is transactional and rolls back on failure; files are not. Doing
   * files first means a failure leaves extra files on disk and the database
   * untouched — harmless, and the next restore overwrites them. The other
   * order could leave rows pointing at files that never arrived.
   */
  /**
   * `filesOnly`: lay down (and, in S3 mode, upload) the archive's files and
   * stop — the database is not touched. For rescuing attachments taken off an
   * old server after the new one is already live: restoring the database part
   * too would roll every record back to when the archive was made.
   */
  async restoreFromArchive(filename: string, opts: { filesOnly?: boolean } = {}) {
    const safeFilename = path.basename(filename);
    if (!safeFilename.endsWith('.tar.gz')) {
      throw new BadRequestException('That is not a full archive. Full archives end in .tar.gz.');
    }
    const archivePath = path.join(this.backupDir, safeFilename);
    if (!fs.existsSync(archivePath)) {
      throw new NotFoundException(`Archive "${safeFilename}" not found`);
    }

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lms-restore-'));
    try {
      // Inspect the member list BEFORE unpacking anything.
      //
      // The archive arrived over HTTP from a person. A symlink member is a
      // file-write primitive: it lands in uploads/ looking like an ordinary
      // attachment, and the NEXT restore that carries a regular file at the
      // same path writes straight through it to wherever it points — the
      // app's own compiled code, if that is where it was aimed. Reproduced in
      // the runtime container, so this is observed behaviour, not a worry.
      //
      // GNU tar does strip absolute paths and `..`, with a warning. Relying on
      // a warning for a security property is how this class of bug survives.
      const listing = await this.captureCommand('tar', ['-tvzf', archivePath]);
      const unsafe = unsafeTarEntries(listing);
      if (unsafe.length) {
        throw new BadRequestException(
          `That archive contains entries that cannot be restored safely: ${unsafe.slice(0, 5).join(', ')}`
          + `${unsafe.length > 5 ? ` (and ${unsafe.length - 5} more)` : ''}. `
          + 'Links and paths outside the archive root are refused — a backup produced by this app never contains them.',
        );
      }
      // --no-same-owner/-permissions: the archive does not get to choose who
      // owns what it unpacks, or to hand itself a setuid bit.
      await this.runCommand('tar', ['-xzf', archivePath, '-C', stagingDir, '--no-same-owner', '--no-same-permissions']);

      const staged = fs.readdirSync(stagingDir);
      const dbJson = staged.find((f) => /^db_backup_.*\.json$/.test(f))
        || staged.find((f) => f.endsWith('.json') && !f.startsWith('db_readable'));
      if (!dbJson && !opts.filesOnly) {
        throw new BadRequestException(
          'That archive has no database snapshot inside it — expected a db_backup_*.json alongside the uploads.',
        );
      }

      // Lay the files down first (see above for why this order).
      const repoRoot = process.cwd();
      const stagedUploads = path.join(stagingDir, 'uploads');
      let uploadsRestored = 0;
      let s3Copy: { copied: number; alreadyThere: number; failed: number } | null = null;
      if (fs.existsSync(stagedUploads)) {
        const targetUploads = path.join(repoRoot, 'uploads');
        // Not `cp -Rp`: that recreates symlinks and writes through existing
        // ones. See safe-copy-tree.util.ts for the attack it enables.
        const copy = copyTreeNoSymlinks(stagedUploads, targetUploads);
        uploadsRestored = copy.copied;
        if (copy.skipped.length) {
          this.logger.warn(
            `Restore skipped ${copy.skipped.length} unsafe upload entries: `
            + copy.skipped.map((s) => `${s.entry} (${s.reason})`).join(', '),
          );
        }
        // Files live in S3 in production: put the restored ones there too, or
        // they sit on a disk the next deploy wipes and the app never reads.
        if (sharedStorage().name === 's3') s3Copy = await copyLocalUploadsToBucket(sharedStorage(), this.logger);
      }
      // Said, not just logged: "N files restored to S3" used to be reported
      // even when every copy to the bucket failed (wrong keys, no permission).
      const s3Note = s3Copy && s3Copy.failed > 0
        ? ` ${s3Copy.failed} file${s3Copy.failed === 1 ? '' : 's'} could NOT be copied to S3 — check the bucket name and keys, then run this again.`
        : '';

      if (opts.filesOnly) {
        return {
          success: !s3Copy || s3Copy.failed === 0,
          uploadsRestored,
          message: uploadsRestored
            ? `${uploadsRestored} file${uploadsRestored === 1 ? '' : 's'} restored${sharedStorage().name === 's3' ? ` (${s3Copy?.copied ?? 0} copied to S3, ${s3Copy?.alreadyThere ?? 0} already there)` : ''}. The database was not touched.${s3Note}`
            : 'That archive carried no files. Nothing was changed.',
        };
      }

      // Copy the JSON into backups/ so the restore engine (which reads from
      // there, by basename, deliberately) can see it — and so the operator is
      // left with the snapshot that was actually applied.
      const landedName = `db_upload_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      fs.copyFileSync(path.join(stagingDir, dbJson!), path.join(this.backupDir, landedName));

      const result = await this.restoreFromBackup(landedName);
      const filesNote = (uploadsRestored
        ? ` ${uploadsRestored} uploaded file${uploadsRestored === 1 ? '' : 's'} restored alongside it.`
        : ' The archive carried no uploads, so attachment files were left as they are.') + s3Note;
      return {
        ...result,
        uploadsRestored,
        message: `${result.message || 'Database restored.'}${filesNote}`,
      };
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  /** Spawn without a shell and return stdout — used to inspect an archive
   *  before trusting it. */
  private captureCommand(cmd: string, args: string[]): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const proc = spawn(cmd, args);
      let stdout = '';
      let stderr = '';
      proc.stdout?.on('data', (d) => { stdout += d.toString(); });
      proc.stderr?.on('data', (d) => { stderr += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => code === 0
        ? resolve(stdout)
        : reject(new Error(`${cmd} failed (exit ${code}): ${stderr.trim()}`)));
    });
  }

  /** Spawn without a shell, and fail loudly with the child's stderr. */
  private runCommand(cmd: string, args: string[]): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const proc = spawn(cmd, args);
      let stderr = '';
      proc.stderr?.on('data', (d) => { stderr += d.toString(); });
      proc.on('error', reject);
      proc.on('close', (code) => code === 0
        ? resolve()
        : reject(new Error(`${cmd} failed (exit ${code}): ${stderr.trim()}`)));
    });
  }


  async restoreFromBackup(filename: string) {
    const result = await this.restoreFromBackupFile(filename);
    // A backup taken before 26 Oct has no Finance / Procurement / Inventory
    // departments (or no marker on them). Put them back, as start-up would.
    await ensureRoleHomeDepartments(this.prisma, this.logger);
    return result;
  }

  private async restoreFromBackupFile(filename: string) {
    const safeFilename = path.basename(filename);
    if (!safeFilename.endsWith('.json')) {
      throw new BadRequestException('Only JSON backup files can be restored');
    }

    const filePath = path.join(this.backupDir, safeFilename);
    if (!fs.existsSync(filePath)) {
      throw new NotFoundException(`Backup file "${safeFilename}" not found`);
    }

    let parsed: any;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch {
      throw new BadRequestException('Backup file is not valid JSON.');
    }
    if (!parsed?._meta?.version) {
      throw new BadRequestException('Invalid backup file format (missing _meta).');
    }

    const version = String(parsed._meta.version);
    const { data, sequences } = this.normaliseBackup(parsed, version);

    // v3.0+ carry a SHA-256 of the body. Verify before touching the DB —
    // a corrupted blob is detected here instead of halfway through a
    // wipe.
    if (version === '3.0' && parsed._meta.contentSha256) {
      const recomputed = crypto.createHash('sha256')
        .update(JSON.stringify({ data, sequences }))
        .digest('hex');
      if (recomputed !== parsed._meta.contentSha256) {
        throw new BadRequestException(
          'Backup integrity check failed — file is corrupted. Refusing to restore.',
        );
      }
    }

    // Empty/corrupt-dump guard. The restore below TRUNCATEs every table before
    // re-inserting; if `data` is empty (JSON parsed but the dump is blank,
    // truncated, or the wrong shape) the wipe still runs and inserts NOTHING,
    // leaving a fully-erased database — and the old code reported success:true.
    // A real backup always has many rows and, at minimum, a populated user
    // table (the system can't run with zero users). Refuse BEFORE touching the DB.
    const totalRows = Object.values(data).reduce(
      (sum, rows) => sum + (Array.isArray(rows) ? rows.length : 0),
      0,
    );
    const userRows = Array.isArray(data['user']) ? data['user'].length : 0;
    if (totalRows === 0 || userRows === 0) {
      throw new BadRequestException(
        'Refusing to restore: backup contains no data (0 total rows or no users). ' +
        'The file is empty or corrupt — restoring it would wipe the database.',
      );
    }

    const counts: Record<string, number> = {};
    /** Columns present in the snapshot but no longer in the schema, per table.
     *  Declared out here so the response can report them after the
     *  transaction commits. */
    const droppedColumns: Record<string, string[]> = {};
    /** Columns the schema has but the snapshot does not — these take their
     *  column default on every restored row. See the note at the use site. */
    const defaultedColumns: Record<string, string[]> = {};
    /** Tables in the snapshot that the schema no longer has. Reported for the
     *  same reason dropped columns are: a silent skip looks like success. */
    const unknownTables: string[] = [];
    /** Rows whose manager stage this restore had to settle — see the note at
     *  the use site. Zero on a snapshot taken after that migration. */
    let managerStagesBackfilled = 0;
    // Inventory rows parked as soft-deleted to satisfy the live-name unique
    // index. See the block in the insert phase for why.
    const parkedDuplicates: Array<{ name: string; departmentId: string | null; kept: string; parked: string[] }> = [];
    // Links created by folding the legacy "projects" custom column into the
    // real Project feature, reported so the operator sees it happened.
    let foldedProjectLinks = 0;
    let foldedColumnRemoved = false;
    let foldedLeftover = 0;

    try {
      // Long timeout because large restores can take a while; default 5s
      // would abort halfway through a real lab's data.
      await this.prisma.$transaction(async (tx) => {
        // FK checks off for this transaction only. Requires superuser-or-
        // equivalent (RDS master, GCP postgres, local dev). If this
        // statement fails because the user doesn't have the privilege,
        // bubble up — the UI message will direct the operator to grant
        // it. Worth one error vs the alternative of ~50 if-blocks of
        // dependency-ordered inserts.
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);

        // ---- Wipe phase: TRUNCATE in reverse-tier order (leaves first) ----
        for (const t of TABLES_BY_TIER_DESC) {
          await tx.$executeRawUnsafe(`TRUNCATE TABLE "${t.table}" RESTART IDENTITY CASCADE`);
        }

        // ---- Schema-drift tolerance -------------------------------------
        // A snapshot is a photograph of the database as it was. Migrations
        // land afterwards, so a column present on the day of the snapshot may
        // no longer exist — and createMany rejects the whole table when it
        // meets a key the model does not have.
        //
        // That turned the wipe's own safety net into a trap: the wipe writes
        // "a restorable JSON snapshot" before deleting anything, and the
        // snapshot silently stopped being restorable the moment any migration
        // touched a restored table. A backup from 3 September could not be
        // restored because AssetLocation.departmentId had since become a
        // join table — the restore aborted on that one column and put none of
        // the other 6,500 rows back.
        //
        // Unknown columns are therefore dropped and REPORTED, never silently.
        // The alternative — refusing the restore — leaves the operator with a
        // file full of their data and no way in. The sequence step below
        // already took this view ("sequence dropped since snapshot — ignore");
        // this makes the column path agree with it.
        const colRows: Array<{ table_name: string; column_name: string }> =
          await tx.$queryRawUnsafe(
            `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()`,
          );
        const liveCols = new Map<string, Set<string>>();
        for (const r of colRows) {
          if (!liveCols.has(r.table_name)) liveCols.set(r.table_name, new Set());
          liveCols.get(r.table_name)!.add(r.column_name);
        }

        // ---- Insert phase: createMany in forward-tier order (roots first) ----
        // Keys the snapshot carries that no current model claims. Skipped
        // either way, but SAID rather than passed over — a silent skip looks
        // exactly like a successful restore, which is how a table can quietly
        // stop coming back.
        const knownModels = new Set(BACKUP_TABLES.map((t) => t.model));
        for (const key of Object.keys(data)) {
          if (!knownModels.has(key) && Array.isArray(data[key]) && data[key].length) {
            unknownTables.push(key);
          }
        }

        for (const t of TABLES_BY_TIER_ASC) {
          let rows = data[t.model];
          if (!rows || rows.length === 0) continue;

          const allowed = liveCols.get(t.table);
          if (allowed) {
            const gone = new Set<string>();
            for (const r of rows) {
              for (const k of Object.keys(r)) if (!allowed.has(k)) gone.add(k);
            }
            // The other direction, which used to pass in silence.
            //
            // A snapshot taken before a migration simply has no key for the
            // columns that migration added, so every restored row takes the
            // column DEFAULT. That is usually right and occasionally very
            // wrong: restoring a pre-migration snapshot gave every indent
            // `managerApprovalStatus = PENDING`, including ones approved and
            // shipped months earlier, because PENDING is the default. Nothing
            // in the result said so. Dropped columns were announced; added
            // ones were not.
            //
            // Reported per table so the operator can see what the snapshot
            // predates, rather than discovering it as a queue full of work
            // that was already done.
            const absent = [...allowed].filter((c) => !(c in rows[0]));
            if (absent.length) defaultedColumns[t.table] = absent.sort();

            if (gone.size) {
              droppedColumns[t.table] = [...gone].sort();
              rows = rows.map((r: any) =>
                Object.fromEntries(Object.entries(r).filter(([k]) => allowed.has(k))),
              );
            }
          }

          // InventoryItem carries a UNIQUE index on
          // (lower(btrim(name)), coalesce(departmentId, '')) WHERE deletedAt
          // IS NULL — one live item name per department, case- and
          // whitespace-insensitive. A snapshot from a database WITHOUT that
          // index (a v1 export, or any backup predating the migration) can
          // legitimately contain duplicates: for years two code paths created
          // items unconditionally, so uploading a sheet twice or receiving
          // goods by name produced a second row. createMany inserts the table
          // in one statement, so ONE collision rejects the whole table and the
          // restore dies with a raw Prisma error naming the index.
          //
          // Disabling FK checks above does not help: session_replication_role
          // suppresses triggers, and a unique index is not a trigger.
          //
          // So park the extras instead of failing: the index is PARTIAL, so
          // marking all but one of each colliding group as deleted satisfies
          // it. Every row and every id survives, so requests, BOM lines and
          // inventory events still resolve, and a parked row can be restored
          // from the UI. This is the same bargain as droppedColumns above —
          // let the restore through, and say precisely what was changed.
          //
          // Deliberately NOT merged: each duplicate holds its own stock, and
          // summing them here would invent a number nobody chose. The app has
          // a real merge flow (InventoryEventSource.MERGE) for that decision.
          // Winner = most stock, then earliest createdAt, then lowest id, so
          // the shelf figure people recognise stays visible and the choice is
          // deterministic across re-runs of the same snapshot.
          if (t.model === 'inventoryItem') {
            const groups = new Map<string, any[]>();
            for (const r of rows) {
              if (r.deletedAt) continue; // already parked — the index ignores it
              const key = `${String(r.name ?? '').trim().toLowerCase()}\u0000${r.departmentId ?? ''}`;
              const g = groups.get(key);
              if (g) g.push(r);
              else groups.set(key, [r]);
            }
            const parkedIds = new Set<string>();
            for (const [, g] of groups) {
              if (g.length < 2) continue;
              const ranked = [...g].sort((a, b) =>
                Number(b.stock ?? 0) - Number(a.stock ?? 0) ||
                String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
                String(a.id).localeCompare(String(b.id)),
              );
              const [keep, ...extras] = ranked;
              for (const e of extras) parkedIds.add(e.id);
              parkedDuplicates.push({
                name: keep.name,
                departmentId: keep.departmentId ?? null,
                kept: keep.id,
                parked: extras.map((e) => e.id),
              });
            }
            if (parkedIds.size) {
              const stamp = new Date();
              rows = rows.map((r: any) =>
                parkedIds.has(r.id) ? { ...r, deletedAt: r.deletedAt ?? stamp } : r,
              );
            }
          }

          // Department has a self-reference (parentId → Department.id);
          // even with FK checks off this needs to be roots-then-children
          // so parent rows actually exist when child rows are queried by
          // anything downstream during the restore window. Tier ordering
          // alone can't disambiguate intra-table ordering.
          if (t.model === 'department') {
            const roots = rows.filter((r) => !r.parentId);
            const children = rows.filter((r) => r.parentId);
            if (roots.length) await (tx as any)[t.model].createMany({ data: roots });
            if (children.length) await (tx as any)[t.model].createMany({ data: children });
          } else {
            await (tx as any)[t.model].createMany({ data: rows });
          }
          counts[t.table] = rows.length;
        }

        // ---- Rebuild trigger-maintained columns ----
        // `session_replication_role = 'replica'` above turns off FK checks by
        // suppressing triggers — and it does not distinguish constraint
        // triggers from ours, so every user trigger is off too for the whole
        // restore. InventoryItem."searchText" is maintained BY a trigger
        // (trg_item_search_text, plus trg_custom_value_search_text on the
        // custom-value table), so every row inserted above lands with
        // searchText NULL.
        //
        // That is not a cosmetic gap: inventory search reads this column, so
        // a restored database returns ZERO results for every query while
        // looking completely healthy — 1134 items on screen, nothing findable.
        // Measured on a real restore before this line existed: 1134 rows,
        // 1134 NULLs, and "soldering" matched nothing on a shelf that
        // contained "Mechanic C210 Soldering Tip".
        //
        // Recompute explicitly instead of relying on the trigger, using the
        // same expression the migration's own backfill uses. Runs after the
        // ENTIRE insert loop, not just after InventoryItem, because the
        // expression folds in CustomColumnValue rows, which restore in a
        // later tier.
        try {
          await tx.$executeRawUnsafe(
            `UPDATE "InventoryItem" i
                SET "searchText" = lms_item_search_text(i.id, i.name, i.category::text)`,
          );
        } catch (e: any) {
          // A snapshot restored into a database predating the searchText
          // migration has no such function. Warn rather than fail the whole
          // restore — search will be stale, everything else is intact.
          this.logger.warn(`Restored, but could not rebuild inventory searchText: ${e?.message || e}`);
        }

        // ---- Fold the legacy "projects" custom column into real Projects ----
        // V1 has no working project upload: its bulk importer's header alias
        // list took 'project' and 'projectid' but not 'projects', so a sheet
        // headed "Projects" matched nothing and every row imported unlinked,
        // silently. Inventory worked around it by creating a CUSTOM COLUMN
        // named "projects" and typing the data in there.
        //
        // So every V1 snapshot carries that column, and a plain table-for-table
        // restore faithfully puts it back — leaving the app showing two
        // columns both called Projects, the real one empty and the text one
        // holding all the data. Restoring V1 into V2 is the whole point of
        // this feature, so the fold-up belongs here rather than in a script
        // someone has to remember afterwards.
        //
        // Matching is on the same normalisation the rest of the app uses
        // (trim, collapse runs of whitespace, casefold), so "BeatX  Lite"
        // finds the project "BeatX Lite". A tag that matches NO project is
        // left alone — inventing projects from free text would create a real
        // record out of a typo. Those stay readable in the custom column,
        // which is why it is renamed rather than deleted.
        //
        // allottedQty 0 on every link: a TAG, not a reservation. availableFor()
        // reads a missing link and a zero link identically, and the unallotted
        // pool is stock - SUM(allottedQty), so this reserves nothing and
        // changes no issuing path. ON CONFLICT DO NOTHING so a link that
        // already carries a real allotment is never touched.
        try {
          // Any tag naming a project that does not exist yet becomes one.
          // Without this the column could not be removed without losing those
          // rows -- V1's own project list is incomplete precisely BECAUSE the
          // upload was broken, so the text column is the better record of
          // which projects exist. Name is stored as typed, with runs of
          // whitespace collapsed, so "BeatX  Charging Case" arrives as
          // "BeatX Charging Case".
          await tx.$executeRawUnsafe(`
            INSERT INTO "Project" (id, name, "createdAt", "updatedAt")
            SELECT DISTINCT ON (lower(btrim(regexp_replace(v.value, '\\s+', ' ', 'g'))))
                   gen_random_uuid(),
                   btrim(regexp_replace(v.value, '\\s+', ' ', 'g')),
                   now(), now()
            FROM "CustomColumnValue" v
            JOIN "CustomColumn" c ON c.id = v."customColumnId"
            WHERE lower(btrim(c.name)) = 'projects'
              AND btrim(coalesce(v.value, '')) <> ''
              AND NOT EXISTS (
                SELECT 1 FROM "Project" p
                 WHERE lower(btrim(regexp_replace(p.name, '\\s+', ' ', 'g')))
                     = lower(btrim(regexp_replace(v.value, '\\s+', ' ', 'g')))
              )`);

          const folded: Array<{ linked: bigint }> = await tx.$queryRawUnsafe(`
            WITH tagged AS (
              SELECT v."inventoryItemId" AS item_id,
                     lower(btrim(regexp_replace(v.value, '\\s+', ' ', 'g'))) AS norm
              FROM "CustomColumnValue" v
              JOIN "CustomColumn" c ON c.id = v."customColumnId"
              WHERE lower(btrim(c.name)) = 'projects'
                AND btrim(coalesce(v.value, '')) <> ''
            ), matched AS (
              SELECT DISTINCT t.item_id, p.id AS project_id
              FROM tagged t
              JOIN "Project" p
                ON lower(btrim(regexp_replace(p.name, '\\s+', ' ', 'g'))) = t.norm
              JOIN "InventoryItem" i ON i.id = t.item_id
            ), ins AS (
              INSERT INTO "InventoryItemProject" ("inventoryItemId", "projectId", "allottedQty", "createdAt")
              SELECT m.item_id, m.project_id, 0, now() FROM matched m
              ON CONFLICT ("inventoryItemId", "projectId") DO NOTHING
              RETURNING 1
            )
            SELECT count(*)::bigint AS linked FROM ins`);
          foldedProjectLinks = Number(folded?.[0]?.linked ?? 0);

          // Now drop the column outright. Every tag it held is represented as
          // a real project link, so leaving it would just be the duplicate
          // Projects column all over again. CustomColumnValue is ON DELETE
          // CASCADE, so its rows go with it.
          //
          // Guarded on there being nothing left unmatched, which after the
          // INSERT above should be impossible -- but an unmatched row here
          // would mean deleting data with no replacement, so it keeps the
          // column instead and says so rather than destroying it quietly.
          const leftover: Array<{ n: bigint }> = await tx.$queryRawUnsafe(`
            SELECT count(*)::bigint AS n
            FROM "CustomColumnValue" v
            JOIN "CustomColumn" c ON c.id = v."customColumnId"
            WHERE lower(btrim(c.name)) = 'projects'
              AND btrim(coalesce(v.value, '')) <> ''
              AND NOT EXISTS (
                SELECT 1 FROM "Project" p
                 WHERE lower(btrim(regexp_replace(p.name, '\\s+', ' ', 'g')))
                     = lower(btrim(regexp_replace(v.value, '\\s+', ' ', 'g')))
              )`);
          foldedLeftover = Number(leftover?.[0]?.n ?? 0);
          if (foldedLeftover === 0) {
            // Delete the VALUES first, explicitly.
            //
            // CustomColumnValue.customColumnId is ON DELETE CASCADE, so
            // dropping the column ought to take its rows with it — but a
            // cascade is implemented as an FK trigger, and this whole restore
            // runs under `session_replication_role = 'replica'`, which
            // disables triggers. Exactly the mechanism that skips the
            // searchText trigger further up; it bites here too.
            //
            // Relying on the cascade left 629 orphaned value rows pointing at
            // a column that no longer existed: invisible in the UI, since
            // nothing renders a column that is gone, but a violated foreign
            // key and junk that every later backup would carry forward.
            await tx.$executeRawUnsafe(
              `DELETE FROM "CustomColumnValue" v
                USING "CustomColumn" c
                WHERE v."customColumnId" = c.id
                  AND lower(btrim(c.name)) = 'projects'`,
            );
            await tx.$executeRawUnsafe(
              `DELETE FROM "CustomColumn" WHERE lower(btrim(name)) = 'projects'`,
            );
            foldedColumnRemoved = true;
          }
        } catch (e: any) {
          // Never fail a restore over this. The data is in; the worst case is
          // the two columns the operator already had before restoring.
          this.logger.warn(`Restored, but could not fold the legacy projects column: ${e?.message || e}`);
        }

        // ---- Sequence restore ----
        // Done AFTER inserts so any auto-incremented sequences the
        // createMany calls touched get re-overridden to the captured
        // snapshot value. Codes generated post-restore continue from
        // the right place. Silent skip on sequences that no longer
        // exist (schema may have drifted between snapshot + restore).
        for (const seq of sequences || []) {
          await tx.$executeRawUnsafe(
            `SELECT setval($1::regclass, $2::bigint, $3::boolean)`,
            seq.name, seq.lastValue, seq.isCalled,
          ).catch(() => { /* sequence dropped since snapshot — ignore */ });
        }

        // Re-apply the data migrations a snapshot can predate.
        //
        // A migration does two things: change the shape, and fix up the rows
        // that already existed. A restore only ever gets the first — the
        // schema is already migrated, so the fix-up ran long ago against rows
        // that this snapshot is about to replace. Anything the migration
        // BACKFILLED has to be redone here or the restored rows carry column
        // defaults that are wrong for them.
        //
        // The manager-approval stage is the live example. Its migration marks
        // every already-tech-approved indent as settled, so they do not
        // reappear in a manager's queue. Restore a snapshot from before that
        // migration and all of them come back as PENDING — approved, ordered,
        // received indents asking for a signature they were never going to
        // need. Idempotent: it only touches rows that are still at the
        // default, so re-running it on a current snapshot changes nothing.
        managerStagesBackfilled = await tx.$executeRawUnsafe(`
          UPDATE "Indent"
             SET "managerApprovalStatus" = 'APPROVED',
                 "managerApprovalSkipped" = true
           WHERE "techApprovalStatus" = 'APPROVED'
             AND "managerApprovalStatus" = 'PENDING'
             AND "managerApprovalSkipped" = false
             AND "managerApprovedById" IS NULL
        `);
      }, { timeout: 300000 });

      // A restore TRUNCATEs every table, including ones whose contents are
      // established at BOOT rather than by a user — so the snapshot has
      // nothing to put back. CategoryDepreciationDefault is the one that
      // bites: it is created on startup, a snapshot taken before that feature
      // carries zero rows, and after a restore the table sits empty until
      // somebody restarts the API. While it is empty every new asset is saved
      // with no useful life and no method, and the monthly posting skips all
      // of them — depreciation silently stops running, with nothing on screen
      // to say so.
      //
      // Re-seeding here is create-only (it never overwrites a Finance
      // override), so it is safe whether or not the snapshot had the rows.
      let defaultsRestored = 0;
      try {
        defaultsRestored = await this.depreciation.ensureCategoryDefaults();
      } catch (e: any) {
        this.logger.warn(`Restored, but could not re-seed depreciation defaults: ${e?.message || e}`);
      }

      const droppedNote = Object.keys(droppedColumns).length
        ? ` Columns no longer in the schema were dropped: ${Object.entries(droppedColumns).map(([t, c]) => `${t}(${c.join(', ')})`).join('; ')}.`
        : '';
      // The counterpart. An operator restoring an older snapshot needs to know
      // which fields it could not carry, because those rows now hold a default
      // rather than a value — stated up front instead of discovered later.
      const defaultedNote = Object.keys(defaultedColumns).length
        ? ` This snapshot predates some columns, which took their defaults: ${Object.entries(defaultedColumns).map(([t, c]) => `${t}(${c.join(', ')})`).join('; ')}.`
        : '';
      const unknownTableNote = unknownTables.length
        ? ` Tables in the snapshot that no longer exist were skipped: ${unknownTables.join(', ')}.`
        : '';
      const backfillNote = managerStagesBackfilled
        ? ` ${managerStagesBackfilled} already-approved indent${managerStagesBackfilled === 1 ? '' : 's'} had the manager stage settled, so they do not reappear awaiting approval.`
        : '';
      // Say it in the message, not just the payload: a parked row is invisible
      // in the UI afterwards, so someone counting items post-restore needs to
      // know why the number is lower than the snapshot's.
      const parkedCount = parkedDuplicates.reduce((n, d) => n + d.parked.length, 0);
      const parkedNote = parkedCount
        ? ` ${parkedCount} duplicate inventory item${parkedCount === 1 ? '' : 's'} across `
          + `${parkedDuplicates.length} name${parkedDuplicates.length === 1 ? '' : 's'} were restored as deleted, `
          + `because a live item name must be unique per department. Nothing was lost — `
          + `review them under deleted items and merge if they are genuinely the same part.`
        : '';
      // Say it, because the operator is about to look at a Projects column
      // that suddenly has data in it and a custom column that changed name.
      const foldedNote = foldedProjectLinks || foldedColumnRemoved
        ? ` The legacy "projects" custom column was folded into the real Projects column `
          + `(${foldedProjectLinks} item-project link${foldedProjectLinks === 1 ? '' : 's'})`
          + (foldedColumnRemoved
              ? ' and removed, so there is now one Projects column.'
              : `, but kept: ${foldedLeftover} value(s) name a project that could not be created, `
                + 'so deleting it would have lost them.')
        : '';
      return {
        success: true,
        message: `Database restored from "${safeFilename}" (v${version}).${droppedNote}${defaultedNote}${unknownTableNote}${backfillNote}${parkedNote}${foldedNote}`,
        version,
        // Named so the caller can see exactly what did NOT come back, rather
        // than discovering it later as missing data.
        droppedColumns,
        // Same contract for rows that came back but are not live.
        parkedDuplicates,
        defaultsRestored,
        counts,
        tableCount: Object.keys(counts).length,
        rowCount: Object.values(counts).reduce((a, b) => a + b, 0),
      };
    } catch (error: any) {
      this.logger.error(`Restore failed: ${error?.message || error}`);
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      // Surface superuser-privilege errors with a useful hint.
      if (/permission denied to set parameter "session_replication_role"/i.test(String(error?.message))) {
        throw new InternalServerErrorException(
          'Restore requires the DB user to have permission to SET session_replication_role. ' +
          'Grant rds_superuser (AWS) / cloudsqlsuperuser (GCP) / local superuser to the app role.',
        );
      }
      // Logged in full above; NOT echoed to the caller. A Prisma failure
      // message is a dump of the offending row and the model's field list —
      // table names, column names and live data — handed to whoever clicked
      // the button. The operator needs to know it failed and that nothing
      // changed; the detail belongs in the server log.
      throw new InternalServerErrorException(
        'The restore failed and was rolled back — the database is unchanged. '
        + 'The reason is in the server log; check that the snapshot matches this version of the app.',
      );
    }
  }

  /**
   * Read whichever version of the backup format we're given and return
   * a `{ data, sequences }` pair the restore engine can chew on.
   *
   *   - v3.0: flat `data` map + `sequences` array. Just pass through.
   *   - v2.0: nested {superAdmin, inventory, procurement, system} —
   *     flatten into a model-keyed map.
   *   - v1.0: top-level table arrays (`users`, `departments`, ...) —
   *     remap each to its Prisma model name.
   *
   * Unknown table arrays at the top level of older backups are kept,
   * so a v1.x backup that snuck in an extra section won't lose data.
   */
  private normaliseBackup(parsed: any, version: string): { data: Record<string, any[]>; sequences: BackupV3['sequences'] } {
    if (version === '3.0') {
      return {
        data: parsed.data || {},
        sequences: parsed.sequences || [],
      };
    }

    // v1.0 / v2.0 had keys like `users`, `inventoryItems`, etc. — those
    // ARE the Prisma model names (camelCase) so they map 1:1 into our
    // tier-keyed map. The structured wrapper from v2 is just a layer of
    // grouping; we collapse it.
    let flat: Record<string, any> = {};
    if (version === '2.0' && parsed.superAdmin) {
      flat = {
        ...(parsed.superAdmin || {}),
        ...(parsed.inventory || {}),
        ...(parsed.procurement || {}),
        ...(parsed.system || {}),
      };
    } else {
      // v1.0 + fallback: copy every non-meta key.
      for (const [key, value] of Object.entries(parsed)) {
        if (key === '_meta') continue;
        flat[key] = value;
      }
    }

    // Keep only arrays whose key matches a known Prisma model name.
    const data: Record<string, any[]> = {};
    for (const t of BACKUP_TABLES) {
      if (Array.isArray(flat[t.model])) data[t.model] = flat[t.model];
    }
    return { data, sequences: [] };
  }

  /**
   * Wipe transactional data while keeping master/config data intact.
   *
   * What's destroyed (always):
   *   - Component requests + their resp.persons, returns, extensions, approvals
   *   - Indents + items, status logs, resp.persons, quotations, vendor allocations
   *   - BOM lists + items, custom items, resp.persons
   *   - Notifications, conversations, messages, call events (activity log)
   *   - Inventory events, custom-column values (audit + per-row data)
   *   - Upload batches, vendor edit history, vendor forms (intake-time noise)
   *   - Feedback submissions
   *
   * Optional scopes (caller-controlled):
   *   - `inventoryItems`     → wipes the inventory catalog (+ project links)
   *   - `fixedAssets`        → wipes the asset register + custom values + events
   *   - `projects`           → wipes projects (cascade clears inventory links)
   *
   * What's ALWAYS kept (master data + auth):
   *   - Users (incl. all roles), Departments, AdminDepartment, ManagerUser
   *   - VendorCodes, CategorySettings, VaultConfig, PlatformCredentials
   *   - BackupConfig (so off-site backup keeps running)
   *   - Subscriptions, Companies, AssetLocations, FixedAssetCustomField defs
   *   - CustomColumn definitions (per-row values wiped, defs kept)
   *
   * Uses raw SQL inside a single transaction with TRUNCATE ... CASCADE so:
   *   - Soft-delete middleware is bypassed → true hard delete, no `deletedAt`
   *     ghosts to confuse future queries.
   *   - Serial counters (BOM-, REQ-, IND-) reset to 1 via RESTART IDENTITY.
   *   - All-or-nothing: any failure rolls the whole wipe back.
   */
  async wipeTransactionalData(opts: {
    inventoryItems?: boolean;
    fixedAssets?: boolean;
    projects?: boolean;
  }): Promise<{
    wiped: Record<string, number>;
    kept: Record<string, number>;
  }> {
    const before = await this.countRelevantTables();

    const alwaysWipe = [
      // Component-request subsystem
      'RequestResponsiblePerson', 'ReturnRecord', 'ExtensionRequest', 'ApprovalHistory', 'ComponentRequest',
      // Indent / procurement subsystem
      'VendorAllocation', 'QuotationItem', 'Quotation', 'IndentStatusLog',
      'IndentResponsiblePerson', 'IndentItem', 'Indent',
      // BOM subsystem
      'BomListItem', 'BomListCustomItem', 'BomListResponsiblePerson', 'BomListAuditEntry', 'BomList',
      // Activity / notifications / messaging
      'Notification', 'Message', 'ConversationMember', 'Conversation',
      // Audit trails (stock movement, fixed asset history)
      'InventoryEvent', 'FixedAssetEvent', 'FixedAssetMaintenance', 'FixedAssetApproval',
      // Per-row values for custom columns (column definitions are kept)
      'CustomColumnValue',
      // Intake-time noise
      'UploadBatch', 'VendorEditHistory', 'VendorForm',
      // Feedback submissions
      'Feedback',
    ];

    const optional: string[] = [];
    if (opts.fixedAssets) optional.push('FixedAssetCustomFieldValue', 'DepreciationEntry', 'FixedAsset');
    if (opts.inventoryItems) optional.push('InventoryItemProject', 'InventoryItem');
    if (opts.projects) optional.push('Project');

    const allTables = [...alwaysWipe, ...optional];
    const quoted = allTables.map((t) => `"${t}"`).join(', ');
    const sql = `TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`;

    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(sql);
    });

    const after = await this.countRelevantTables();
    const wiped: Record<string, number> = {};
    const kept: Record<string, number> = {};
    for (const tbl of Object.keys(before)) {
      if (allTables.includes(tbl)) {
        wiped[tbl] = before[tbl];
      } else {
        kept[tbl] = after[tbl];
      }
    }
    return { wiped, kept };
  }

  /**
   * Snapshot row counts for the tables touched (or deliberately preserved)
   * by the wipe. Used to build the "X rows removed / Y kept" summary the
   * UI shows in the toast + audit log.
   *
   * Implemented as a single UNION ALL query so the 19 counts cost one
   * round-trip instead of 19. Identifiers are hand-validated against a
   * fixed allow-list (the array below) — none of these strings ever
   * come from user input, so the raw interpolation is safe.
   */
  private async countRelevantTables(): Promise<Record<string, number>> {
    const tables = [
      // Wipe candidates (transactional)
      'ComponentRequest', 'Indent', 'BomList', 'Notification', 'Conversation',
      'ApprovalHistory', 'IndentItem', 'IndentStatusLog',
      'InventoryEvent', 'FixedAssetEvent', 'FixedAsset',
      // Always-kept (master)
      'User', 'Department', 'Project', 'InventoryItem', 'VendorCode',
      'CategorySetting', 'VaultConfig', 'BackupConfig',
    ];
    // Build: SELECT 'TableA' AS name, COUNT(*) AS count FROM "TableA"
    //        UNION ALL SELECT 'TableB' AS name, COUNT(*) AS count FROM "TableB" …
    const sql = tables
      .map((t) => `SELECT '${t}' AS name, COUNT(*)::bigint AS count FROM "${t}"`)
      .join(' UNION ALL ');
    const rows = await this.prisma.$queryRawUnsafe<Array<{ name: string; count: bigint }>>(sql);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.name] = Number(r.count);
    return out;
  }
}

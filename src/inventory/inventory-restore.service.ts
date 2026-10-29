import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaClient, Prisma, ComponentCategory, InventoryEventType, InventoryEventSource } from '@prisma/client';
import * as XLSX from 'xlsx';
import { AuthenticatedUser } from '../common/interfaces';
import { computeStockStatus } from '../common/utils/stock-status.util';
import { findItemNameClash } from './item-name-clash.util';
import { lockItemRows } from './inventory-allocation.service';
import { normaliseItemName } from './item-name.util';
import {
  parseRestoreSheets, fileLinksFor, sameLinks, describeLinks, chosenStock, nameKey, round2,
  TOTAL_FIELDS, type FileItem, type LinkSpec, type ParsedRestoreFile, type StockChoice, type TotalField,
} from './inventory-restore.util';

/**
 * "Restore from download" on the Component Database.
 *
 * The inventory team downloads the shelf before an upgrade or a big change.
 * If the counts come out wrong, they upload that file here: the preview shows
 * every item that differs, they choose per item (the file's count, the app's,
 * or both added), and on confirm the chosen values are written in ONE
 * transaction — all or nothing.
 *
 * This is NOT the Super Admin's database restore. That replaces everything —
 * indents, requests, users — with the snapshot. This touches inventory items
 * only, and only the fields the person ticked, and every count it changes is
 * logged as a stock adjustment with their name and reason, like Adjust Stock.
 *
 * Preview and apply both re-read the file. Apply takes only CHOICES from the
 * client (which items, which fields, which count), never values, so what is
 * written is exactly what the file says; and each item carries the
 * `updatedAt` seen at preview, so an item that moved in between (an issue, a
 * receipt) is refused rather than overwritten from a stale picture.
 */

type AppItem = Prisma.InventoryItemGetPayload<{
  select: {
    id: true; name: true; departmentId: true; stock: true; unit: true; category: true;
    rackAddress: true; containerName: true; trayNumber: true; isShared: true;
    totalReceived: true; totalIssued: true; totalReturned: true; totalDisposed: true; updatedAt: true;
    department: { select: { name: true } };
    projectLinks: { select: { allottedQty: true; rackAddress: true; containerName: true; trayNumber: true; project: { select: { id: true; name: true } } } };
  };
}>;

export interface FieldDiff { field: string; label: string; app: string; file: string }

export interface PreviewItem {
  itemId: string;
  /** updatedAt at preview — apply refuses the item if it has moved since. */
  v: string;
  row: number;
  name: string;
  department: string;
  unit: string;
  /** The count in the app now (also when it matches the file). */
  count: number;
  stock: { app: number; file: number } | null;
  fields: FieldDiff[];
  /** Reserved for projects now, and per the file. */
  reserved: { app: number; file: number };
  warnings: string[];
}

interface Analysis {
  parsed: ParsedRestoreFile;
  hasAllotments: boolean;
  /** Lifetime totals this file can be trusted for — see analyse(). Apply writes only these. */
  trustedTotals: TotalField[];
  /**
   * Taken with a filter on. Such a file does not describe the whole shelf:
   * under a project filter its Projects / Allotments cover one project and its
   * Rack / Container / Tray are that project's, and every item the filter hid
   * would look "not in the file". So projects, locations and "set to 0" are
   * not offered from it — only counts and the item's own details.
   */
  filtered: boolean;
  same: number;
  different: PreviewItem[];
  notInApp: Array<{ row: number; name: string; department: string; stock: number; unit: string; category: string; inDeletedItems: boolean; problems: string[] }>;
  notInFile: Array<{ itemId: string; v: string; name: string; department: string; stock: number; unit: string; reserved: number }>;
  duplicates: Array<{ name: string; rows: number[] }>;
  missingProjects: string[];
  problems: string[];
  // For apply.
  fileByItem: Map<string, FileItem>;
  fileByRow: Map<number, FileItem>;
  appById: Map<string, AppItem>;
  deptByName: Map<string, string>;
  projectByName: Map<string, string>;
  customByHeader: Map<string, { id: string; name: string }>;
  /** itemId → custom column id → current value */
  appCustom: Map<string, Map<string, string>>;
}

const LOC_FIELDS = [
  { field: 'rack', col: 'rackAddress', label: 'Rack' },
  { field: 'container', col: 'containerName', label: 'Container' },
  { field: 'tray', col: 'trayNumber', label: 'Tray' },
] as const;

const TOTAL_LABEL: Record<TotalField, string> = {
  totalReceived: 'Received', totalIssued: 'Issued', totalReturned: 'Returned', totalDisposed: 'Disposed',
};

const num = (v: unknown) => round2(Number(v ?? 0));
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const MAX_ERRORS_SHOWN = 15;

@Injectable()
export class InventoryRestoreService {
  constructor(private prisma: PrismaClient) {}

  private readWorkbook(buffer: Buffer): Record<string, unknown[][]> {
    try {
      const wb = XLSX.read(buffer, { type: 'buffer' });
      const out: Record<string, unknown[][]> = {};
      for (const n of wb.SheetNames) out[n] = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: null, raw: true });
      return out;
    } catch {
      throw new BadRequestException('Could not read this file. Upload the .xlsx made by the Download button on this page.');
    }
  }

  private appLinks(item: AppItem): LinkSpec[] {
    return item.projectLinks.filter((l) => l.project).map((l) => ({
      project: normaliseItemName(l.project.name),
      qty: num(l.allottedQty),
      rack: str(l.rackAddress), container: str(l.containerName), tray: str(l.trayNumber),
    }));
  }

  private async analyse(buffer: Buffer): Promise<Analysis> {
    const [customColumns, departments, projects] = await Promise.all([
      this.prisma.customColumn.findMany({ select: { id: true, name: true } }),
      this.prisma.department.findMany({ select: { id: true, name: true } }),
      this.prisma.project.findMany({ select: { id: true, name: true } }),
    ]);
    const parsed = parseRestoreSheets(this.readWorkbook(buffer), customColumns.map((c) => c.name));
    const hasAllotments = parsed.allotments !== null;
    // Issued / Returned / Disposed were written as 0 by every download before
    // the Info sheet was added — the export never selected them. Restoring
    // those zeros would wipe real history, so they are only trusted from a
    // download that has the Info sheet. Received was always real.
    const trustedTotals: TotalField[] = parsed.info.downloadedAt ? [...TOTAL_FIELDS] : ['totalReceived'];
    const filtered = !!parsed.info.filters && parsed.info.filters.toLowerCase() !== 'none';

    const deptByName = new Map(departments.map((d) => [nameKey(d.name), d.id]));
    const projectByName = new Map(projects.map((p) => [nameKey(p.name), p.id]));
    const headerKey = (h: string) => h.toLowerCase().replace(/\s+/g, '');
    const customByHeader = new Map<string, { id: string; name: string }>();
    for (const h of parsed.customHeaders) {
      const col = customColumns.find((c) => headerKey(c.name) === headerKey(h));
      if (col) customByHeader.set(h, col);
    }

    const appItems: AppItem[] = await this.prisma.inventoryItem.findMany({
      where: { deletedAt: null },
      select: {
        id: true, name: true, departmentId: true, stock: true, unit: true, category: true,
        rackAddress: true, containerName: true, trayNumber: true, isShared: true,
        totalReceived: true, totalIssued: true, totalReturned: true, totalDisposed: true, updatedAt: true,
        department: { select: { name: true } },
        projectLinks: { select: { allottedQty: true, rackAddress: true, containerName: true, trayNumber: true, project: { select: { id: true, name: true } } } },
      },
    });
    const appById = new Map(appItems.map((i) => [i.id, i]));
    // Items sitting in "Deleted items": a file row for one of these is
    // brought back rather than created again, so its history stays with it.
    // Not rows an "Undo upload" took back — those never happened.
    const deleted = await this.prisma.inventoryItem.findMany({
      where: { deletedAt: { not: null }, uploadUndoneAt: null },
      select: { name: true, departmentId: true },
    });
    const deletedKeys = new Set(deleted.map((d) => `${nameKey(d.name)}|${d.departmentId ?? ''}`));
    const appByKey = new Map<string, AppItem[]>();
    for (const i of appItems) {
      const k = nameKey(i.name);
      appByKey.set(k, [...(appByKey.get(k) ?? []), i]);
    }

    const appCustom = new Map<string, Map<string, string>>();
    if (customByHeader.size > 0) {
      const values = await this.prisma.customColumnValue.findMany({
        where: { customColumnId: { in: [...customByHeader.values()].map((c) => c.id) } },
        select: { customColumnId: true, inventoryItemId: true, value: true },
      });
      for (const v of values) {
        if (!appCustom.has(v.inventoryItemId)) appCustom.set(v.inventoryItemId, new Map());
        appCustom.get(v.inventoryItemId)!.set(v.customColumnId, str(v.value));
      }
    }

    const problems = [...parsed.problems];
    const missingProjects = new Map<string, string>();
    const noteProjects = (links: LinkSpec[]) => {
      for (const l of links) if (!projectByName.has(nameKey(l.project))) missingProjects.set(nameKey(l.project), l.project);
    };

    const matched = new Set<string>();
    const firstRowFor = new Map<string, number>();
    const dupes = new Map<string, { name: string; rows: number[] }>();
    const fileByItem = new Map<string, FileItem>();
    const fileByRow = new Map<number, FileItem>();
    const different: PreviewItem[] = [];
    const notInApp: Analysis['notInApp'] = [];
    let same = 0;

    for (const f of parsed.items) {
      fileByRow.set(f.row, f);
      // The same name twice in one department of the file: the first row is
      // used, the rest are listed. Picking a winner silently would make the
      // outcome depend on row order without anyone knowing.
      const dupKey = `${f.key}|${nameKey(f.department)}`;
      if (firstRowFor.has(dupKey)) {
        const d = dupes.get(dupKey) ?? { name: f.name, rows: [firstRowFor.get(dupKey)!] };
        d.rows.push(f.row);
        dupes.set(dupKey, d);
        continue;
      }
      firstRowFor.set(dupKey, f.row);

      const candidates = (appByKey.get(f.key) ?? []).filter((c) => !matched.has(c.id));
      let app = candidates.find((c) => nameKey(c.department?.name) === nameKey(f.department));
      // Moved to another department since the download: still the same item
      // when the name points at exactly one.
      if (!app && candidates.length === 1) app = candidates[0];
      if (!app) {
        if (candidates.length > 1) {
          problems.push(`Row ${f.row} (${f.name}): several items have this name in other departments — skipped. Fix it by hand.`);
          continue;
        }
        const reasons: string[] = [];
        if (!deptByName.has(nameKey(f.department))) reasons.push(f.department ? `department "${f.department}" does not exist` : 'no department');
        if (!Object.values(ComponentCategory).includes(f.category as ComponentCategory)) reasons.push(`category "${f.category}" is not a known category`);
        const links = fileLinksFor(f, parsed.allotments, []);
        noteProjects(links);
        const reserved = links.reduce((s, l) => s + l.qty, 0);
        if (reserved > f.stock) reasons.push(`${reserved} reserved for projects but the count is ${f.stock}`);
        const deptId = deptByName.get(nameKey(f.department));
        notInApp.push({
          row: f.row, name: f.name, department: f.department, stock: f.stock, unit: f.unit, category: f.category,
          inDeletedItems: !!deptId && deletedKeys.has(`${f.key}|${deptId}`), problems: reasons,
        });
        continue;
      }
      matched.add(app.id);
      fileByItem.set(app.id, f);

      const appLinks = this.appLinks(app);
      const fileLinks = fileLinksFor(f, parsed.allotments, appLinks);
      const fields: FieldDiff[] = [];
      const warnings: string[] = [];
      const push = (field: string, label: string, a: string, b: string) => fields.push({ field, label, app: a || '—', file: b || '—' });

      if (f.unit && f.unit.toUpperCase() !== str(app.unit).toUpperCase()) push('unit', 'Unit', str(app.unit), f.unit);
      if (!filtered) {
        for (const l of LOC_FIELDS) {
          if (f[l.field] !== str(app[l.col])) push(l.field, l.label, str(app[l.col]), f[l.field]);
        }
      }
      if (f.category && f.category !== app.category) {
        if (Object.values(ComponentCategory).includes(f.category as ComponentCategory)) push('category', 'Category', app.category, f.category);
        else warnings.push(`Category "${f.category}" in the file is not a known category — left as it is.`);
      }
      if (f.department && nameKey(f.department) !== nameKey(app.department?.name)) {
        if (deptByName.has(nameKey(f.department))) push('department', 'Department', str(app.department?.name), f.department);
        else warnings.push(`Department "${f.department}" in the file does not exist — left as it is.`);
      }
      if (f.shared !== null && f.shared !== app.isShared) push('shared', 'Shared', app.isShared ? 'Yes' : 'No', f.shared ? 'Yes' : 'No');
      if (!filtered && !sameLinks(fileLinks, appLinks)) {
        push('projects', hasAllotments ? 'Projects & reservations' : 'Projects', describeLinks(appLinks), describeLinks(fileLinks));
        noteProjects(fileLinks);
      }
      const totalDiffs = trustedTotals.filter((t) => f.totals[t] !== undefined && f.totals[t] !== num(app[t]));
      if (totalDiffs.length > 0) {
        push('totals', 'Lifetime totals',
          totalDiffs.map((t) => `${TOTAL_LABEL[t]} ${num(app[t])}`).join(' · '),
          totalDiffs.map((t) => `${TOTAL_LABEL[t]} ${f.totals[t]}`).join(' · '));
      }
      for (const [header, col] of customByHeader) {
        const fv = f.custom[header] ?? '';
        const av = appCustom.get(app.id)?.get(col.id) ?? '';
        if (fv !== av) push(`custom:${col.id}`, col.name, av, fv);
      }

      const stock = num(app.stock) !== f.stock ? { app: num(app.stock), file: f.stock } : null;
      const reserved = { app: appLinks.reduce((s, l) => s + l.qty, 0), file: fileLinks.reduce((s, l) => s + l.qty, 0) };
      if (!stock && fields.length === 0) { same++; continue; }
      if (stock && reserved.app > stock.file && !fields.some((x) => x.field === 'projects')) {
        warnings.push(`${reserved.app} of this is reserved for projects, more than the file's count of ${stock.file}. Free the reservation on Allot Items first, or keep the current count.`);
      }
      different.push({
        itemId: app.id, v: app.updatedAt.toISOString(), row: f.row, name: app.name,
        department: str(app.department?.name), unit: str(app.unit), count: num(app.stock), stock, fields, reserved, warnings,
      });
    }

    const notInFile = filtered ? [] : appItems
      .filter((i) => !matched.has(i.id))
      .map((i) => ({
        itemId: i.id, v: i.updatedAt.toISOString(), name: i.name, department: str(i.department?.name),
        stock: num(i.stock), unit: str(i.unit), reserved: this.appLinks(i).reduce((s, l) => s + l.qty, 0),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      parsed, hasAllotments, trustedTotals, filtered, same, different, notInApp, notInFile,
      duplicates: [...dupes.values()],
      missingProjects: [...missingProjects.values()].sort(),
      problems, fileByItem, fileByRow, appById, deptByName, projectByName, customByHeader, appCustom,
    };
  }

  async preview(buffer: Buffer, fileName: string) {
    const a = await this.analyse(buffer);
    if (a.parsed.items.length === 0) {
      throw new BadRequestException(a.problems[0] ?? 'This file has no items in it.');
    }
    return {
      fileName,
      info: a.parsed.info,
      hasAllotments: a.hasAllotments,
      filtered: a.filtered,
      summary: {
        inFile: a.parsed.items.length,
        same: a.same,
        different: a.different.length,
        notInApp: a.notInApp.length,
        notInFile: a.notInFile.length,
      },
      different: a.different,
      notInApp: a.notInApp,
      notInFile: a.notInFile,
      duplicates: a.duplicates,
      missingProjects: a.missingProjects,
      problems: a.problems,
    };
  }

  async apply(
    currentUser: AuthenticatedUser,
    buffer: Buffer,
    fileName: string,
    decisions: {
      reason?: string;
      items?: Array<{ itemId: string; v: string; stock?: StockChoice; fields?: string[] }>;
      zeroOut?: Array<{ itemId: string; v: string }>;
      create?: number[];
      createProjects?: boolean;
    },
  ) {
    const reason = str(decisions?.reason);
    if (!reason) throw new BadRequestException('Say why you are restoring — it is saved on every change.');
    if (reason.length > 500) throw new BadRequestException('Keep the reason under 500 characters.');
    const items = Array.isArray(decisions?.items) ? decisions.items : [];
    const zeroOut = Array.isArray(decisions?.zeroOut) ? decisions.zeroOut : [];
    const create = Array.isArray(decisions?.create) ? decisions.create.map(Number) : [];
    if (items.length + zeroOut.length + create.length === 0) throw new BadRequestException('Nothing was selected to restore.');
    for (const it of items) {
      if (it.stock && !['file', 'keep', 'add'].includes(it.stock)) throw new BadRequestException('Unknown count choice.');
    }

    const a = await this.analyse(buffer);
    if (a.filtered && zeroOut.length > 0) {
      throw new BadRequestException('This download was filtered, so it cannot say which items are missing — nothing was set to 0. Use a download taken with no filters.');
    }
    const diffById = new Map(a.different.map((d) => [d.itemId, d]));
    const notInFileById = new Map(a.notInFile.map((d) => [d.itemId, d]));
    const notInAppByRow = new Map(a.notInApp.map((d) => [d.row, d]));
    const errors: string[] = [];
    const note = `Restored from "${normaliseItemName(fileName).slice(0, 120)}": ${reason}`;

    // Everything that changed since the preview, said up front by name.
    const stale: string[] = [];
    for (const it of items) {
      const d = diffById.get(it.itemId);
      if (!d || d.v !== it.v) stale.push(d?.name ?? a.appById.get(it.itemId)?.name ?? 'an item');
    }
    for (const z of zeroOut) {
      const d = notInFileById.get(z.itemId);
      if (!d || d.v !== z.v) stale.push(d?.name ?? a.appById.get(z.itemId)?.name ?? 'an item');
    }
    for (const row of create) if (!notInAppByRow.has(row)) errors.push(`Row ${row} is no longer a new item — upload the file again.`);
    if (stale.length > 0) {
      throw new BadRequestException(
        `Nothing was changed. These items changed after you uploaded the file: ${stale.slice(0, 10).join(', ')}${stale.length > 10 ? ` and ${stale.length - 10} more` : ''}. Upload the file again to see the latest.`,
      );
    }

    const needed = new Map<string, string>();
    const wantLinks = (links: LinkSpec[]) => {
      for (const l of links) if (!a.projectByName.has(nameKey(l.project))) needed.set(nameKey(l.project), l.project);
    };
    for (const it of items) {
      if (it.fields?.includes('projects')) {
        const f = a.fileByItem.get(it.itemId)!;
        wantLinks(fileLinksFor(f, a.parsed.allotments, this.appLinks(a.appById.get(it.itemId)!)));
      }
    }
    for (const row of create) {
      const f = a.fileByRow.get(row);
      if (f) wantLinks(fileLinksFor(f, a.parsed.allotments, []));
    }
    if (needed.size > 0 && !decisions.createProjects) {
      errors.push(`These projects do not exist: ${[...needed.values()].join(', ')}. Tick "create missing projects", or untick their items.`);
    }
    for (const row of create) {
      const n = notInAppByRow.get(row);
      if (n && n.problems.length > 0) errors.push(`Row ${row} (${n.name}): ${n.problems.join('; ')}.`);
    }
    if (errors.length > 0) throw this.refuse(errors);

    let changed = 0, created = 0, zeroed = 0, projectsCreated = 0;
    await this.prisma.$transaction(async (tx) => {
      // Re-checked inside the transaction: the preview check above ran
      // outside it, and an issue can land in between. Locked first, so one
      // cannot land between this check and the writes below either.
      const ids = [...items.map((i) => i.itemId), ...zeroOut.map((z) => z.itemId)];
      await lockItemRows(tx, ids);
      const now = await tx.inventoryItem.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true, name: true, updatedAt: true } });
      const nowById = new Map(now.map((n) => [n.id, n]));
      const moved = [...items, ...zeroOut].filter((i) => nowById.get(i.itemId)?.updatedAt.toISOString() !== i.v);
      if (moved.length > 0) {
        throw this.refuse([`These items changed a moment ago: ${moved.map((m) => nowById.get(m.itemId)?.name ?? 'an item').slice(0, 10).join(', ')}. Upload the file again.`]);
      }

      for (const [key, name] of needed) {
        const p = await tx.project.create({ data: { name }, select: { id: true } });
        a.projectByName.set(key, p.id);
        projectsCreated++;
      }

      const writeLinks = async (itemId: string, links: LinkSpec[]) => {
        const keep = links.map((l) => a.projectByName.get(nameKey(l.project))!);
        await tx.inventoryItemProject.deleteMany({ where: { inventoryItemId: itemId, projectId: { notIn: keep } } });
        for (const l of links) {
          const projectId = a.projectByName.get(nameKey(l.project))!;
          const data = {
            allottedQty: new Prisma.Decimal(l.qty),
            rackAddress: l.rack || null, containerName: l.container || null, trayNumber: l.tray || null,
          };
          await tx.inventoryItemProject.upsert({
            where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
            create: { inventoryItemId: itemId, projectId, ...data },
            update: data,
          });
        }
      };

      const writeCustom = async (itemId: string, f: FileItem, onlyIds?: Set<string>) => {
        for (const [header, col] of a.customByHeader) {
          if (onlyIds && !onlyIds.has(col.id)) continue;
          const value = f.custom[header] ?? '';
          if (value === '') {
            await tx.customColumnValue.deleteMany({ where: { customColumnId: col.id, inventoryItemId: itemId } });
          } else {
            await tx.customColumnValue.upsert({
              where: { customColumnId_inventoryItemId: { customColumnId: col.id, inventoryItemId: itemId } },
              update: { value }, create: { customColumnId: col.id, inventoryItemId: itemId, value },
            });
          }
        }
      };

      for (const it of items) {
        const d = diffById.get(it.itemId)!;
        const app = a.appById.get(it.itemId)!;
        const f = a.fileByItem.get(it.itemId)!;
        const offered = new Set(d.fields.map((x) => x.field));
        const chosen = (it.fields ?? []).filter((x) => offered.has(x));
        const data: Prisma.InventoryItemUncheckedUpdateInput = {};
        const what: string[] = [];

        const appStock = num(app.stock);
        const finalStock = d.stock && it.stock ? chosenStock(it.stock, appStock, f.stock) : appStock;
        if (finalStock !== appStock) {
          data.stock = new Prisma.Decimal(finalStock);
          data.status = computeStockStatus(finalStock);
          what.push(`count ${appStock} → ${finalStock}`);
        }
        if (chosen.includes('unit')) { data.unit = f.unit; what.push('unit'); }
        for (const l of LOC_FIELDS) if (chosen.includes(l.field)) { data[l.col] = f[l.field] || null; what.push(l.label.toLowerCase()); }
        if (chosen.includes('category')) { data.category = f.category as ComponentCategory; what.push('category'); }
        if (chosen.includes('shared')) { data.isShared = !!f.shared; what.push('shared'); }
        if (chosen.includes('totals')) {
          // Only the totals the preview compared. An older download writes 0
          // for Issued / Returned / Disposed whatever the truth was; writing
          // those would wipe real history.
          for (const t of a.trustedTotals) if (f.totals[t] !== undefined) data[t] = new Prisma.Decimal(f.totals[t]!);
          what.push('lifetime totals');
        }
        if (chosen.includes('department')) {
          const deptId = a.deptByName.get(nameKey(f.department))!;
          const clash = await findItemNameClash(tx, app.name, deptId, app.id);
          if (clash) { errors.push(`${app.name}: ${f.department} already has an item with this name — department not changed.`); continue; }
          data.departmentId = deptId;
          what.push('department');
        }

        const links = chosen.includes('projects') ? fileLinksFor(f, a.parsed.allotments, this.appLinks(app)) : this.appLinks(app);
        const reserved = links.reduce((s, l) => s + l.qty, 0);
        if (reserved > finalStock) {
          errors.push(`${app.name}: ${reserved} reserved for projects but the count would be ${finalStock}. Also restore its projects, keep the current count, or free the reservation on Allot Items first.`);
          continue;
        }
        if (chosen.includes('projects')) { await writeLinks(app.id, links); what.push('projects'); }
        const customIds = new Set(chosen.filter((x) => x.startsWith('custom:')).map((x) => x.slice('custom:'.length)));
        if (customIds.size > 0) { await writeCustom(app.id, f, customIds); what.push('custom columns'); }

        if (what.length === 0) continue;
        await tx.inventoryItem.update({
          where: { id: app.id },
          data: { ...data, lastEditedAt: new Date(), lastEditedById: currentUser.id },
        });
        // One entry in the item's history per restored item, even when only a
        // location changed: "who put this back, from what, and why" is the
        // question someone will ask later.
        await tx.inventoryEvent.create({
          data: {
            inventoryItemId: app.id, eventType: InventoryEventType.ADJUSTMENT,
            quantityChange: round2(finalStock - appStock), stockAfter: finalStock,
            performedById: currentUser.id,
            notes: `${note} (${what.join(', ')})`.slice(0, 1000),
          },
        });
        changed++;
      }

      for (const z of zeroOut) {
        const d = notInFileById.get(z.itemId)!;
        if (d.stock === 0) continue;
        if (d.reserved > 0) { errors.push(`${d.name}: ${d.reserved} is reserved for projects — free it on Allot Items before setting the count to 0.`); continue; }
        await tx.inventoryItem.update({
          where: { id: z.itemId },
          data: { stock: new Prisma.Decimal(0), status: computeStockStatus(0), lastEditedAt: new Date(), lastEditedById: currentUser.id },
        });
        await tx.inventoryEvent.create({
          data: {
            inventoryItemId: z.itemId, eventType: InventoryEventType.ADJUSTMENT,
            quantityChange: -d.stock, stockAfter: 0, performedById: currentUser.id,
            notes: `${note} (not in the file — set to 0)`.slice(0, 1000),
          },
        });
        zeroed++;
      }

      for (const row of create) {
        const f = a.fileByRow.get(row)!;
        const deptId = a.deptByName.get(nameKey(f.department))!;
        if (await findItemNameClash(tx, f.name, deptId)) { errors.push(`Row ${row} (${f.name}): already exists in ${f.department}.`); continue; }

        // In "Deleted items"? Bring that one back instead of making a second
        // copy, so its requests and history stay attached to it.
        const gone = await tx.inventoryItem.findFirst({
          where: { deletedAt: { not: null }, uploadUndoneAt: null, departmentId: deptId, name: { equals: f.name, mode: 'insensitive' } },
          orderBy: { deletedAt: 'desc' },
          select: { id: true, stock: true, unit: true },
        });
        if (gone) {
          const before = num(gone.stock);
          await tx.inventoryItem.update({
            where: { id: gone.id },
            data: {
              deletedAt: null, category: f.category as ComponentCategory,
              stock: new Prisma.Decimal(f.stock), status: computeStockStatus(f.stock),
              ...(f.unit ? { unit: f.unit } : {}),
              ...(a.filtered ? {} : { rackAddress: f.rack || null, containerName: f.container || null, trayNumber: f.tray || null }),
              ...(f.shared !== null ? { isShared: f.shared } : {}),
              // Its own lifetime totals are real history; only a download that
              // carries real totals (has the Info sheet) replaces them.
              ...(a.parsed.info.downloadedAt
                ? Object.fromEntries(TOTAL_FIELDS.filter((t) => f.totals[t] !== undefined).map((t) => [t, new Prisma.Decimal(f.totals[t]!)]))
                : {}),
              lastEditedAt: new Date(), lastEditedById: currentUser.id,
            },
          });
          if (!a.filtered) await writeLinks(gone.id, fileLinksFor(f, a.parsed.allotments, []));
          await writeCustom(gone.id, f);
          await tx.inventoryEvent.create({
            data: {
              inventoryItemId: gone.id, eventType: InventoryEventType.ADJUSTMENT,
              quantityChange: round2(f.stock - before), stockAfter: f.stock, performedById: currentUser.id,
              notes: `${note} (brought back from Deleted items with ${f.stock} ${f.unit || gone.unit})`.slice(0, 1000),
            },
          });
          created++;
          continue;
        }

        const received = f.totals.totalReceived ?? f.stock;
        const row_ = await tx.inventoryItem.create({
          data: {
            name: f.name, category: f.category as ComponentCategory, departmentId: deptId,
            stock: new Prisma.Decimal(f.stock), status: computeStockStatus(f.stock),
            unit: f.unit ? f.unit.toUpperCase() : 'PCS',
            ...(a.filtered ? {} : { rackAddress: f.rack || null, containerName: f.container || null, trayNumber: f.tray || null }),
            ...(f.shared !== null ? { isShared: f.shared } : {}),
            totalReceived: new Prisma.Decimal(received),
            ...(a.parsed.info.downloadedAt
              ? {
                  totalIssued: new Prisma.Decimal(f.totals.totalIssued ?? 0),
                  totalReturned: new Prisma.Decimal(f.totals.totalReturned ?? 0),
                  totalDisposed: new Prisma.Decimal(f.totals.totalDisposed ?? 0),
                }
              : {}),
            lastEditedAt: new Date(), lastEditedById: currentUser.id,
          },
          select: { id: true, unit: true },
        });
        if (!a.filtered) await writeLinks(row_.id, fileLinksFor(f, a.parsed.allotments, []));
        await writeCustom(row_.id, f);
        await tx.inventoryEvent.create({
          data: {
            inventoryItemId: row_.id, eventType: InventoryEventType.STOCK_IN, source: InventoryEventSource.BULK_UPLOAD,
            quantityChange: f.stock, stockAfter: f.stock, performedById: currentUser.id,
            notes: `${note} (created with ${f.stock} ${row_.unit})`.slice(0, 1000),
          },
        });
        created++;
      }

      if (errors.length > 0) throw this.refuse(errors);
    }, { timeout: 120_000, maxWait: 10_000 });

    return { changed, created, zeroed, projectsCreated };
  }

  private refuse(errors: string[]): BadRequestException {
    const shown = errors.slice(0, MAX_ERRORS_SHOWN);
    const more = errors.length - shown.length;
    return new BadRequestException(
      `Nothing was changed. Fix these first:\n• ${shown.join('\n• ')}${more > 0 ? `\n…and ${more} more.` : ''}`,
    );
  }
}

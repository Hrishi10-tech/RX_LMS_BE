import { Injectable, ForbiddenException, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient, UserRole, ComponentCategory, InventoryEventType, InventoryEventSource, RequestStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { computeStockStatus } from '../common/utils/stock-status.util';
import * as XLSX from 'xlsx';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { findArchivedMatch, findItemNameClash } from './item-name-clash.util';
import { archiveBackorderNotice, archiveCancelNotice, archiveCancelReason, findSameNameInSet, groupBackordersForNotice, splitForArchive } from './archive-plan.util';
import { NotificationsService } from '../notifications/notifications.service';
import { normaliseItemName } from './item-name.util';
import { parseCsvLine, toCsvLine } from './csv-line.util';

/**
 * A request still in play — waiting, approved, part-issued, out on loan,
 * overdue, or being returned. Deleting an item under any of these left a
 * return or a back-order claim pointing at an item the app no longer finds.
 * (It used to stop only at IN_USE, APPROVED and PENDING.)
 */
import { OpenRequest, openRequestsRefusal } from './open-requests-message.util';

const LIVE_REQUEST_STATUSES: RequestStatus[] = ['PENDING', 'APPROVED', 'YET_TO_ISSUE', 'IN_USE', 'OVERDUE', 'RETURN_REQUESTED'] as RequestStatus[];

type ArchiveRequestRow = OpenRequest & {
  id: string; createdById: string; approvedById: string | null;
  /** The back-order indent raised for this request, if it is still live. */
  backorderIndent: { id: string; serialNo: string } | null;
};

@Injectable()
export class InventoryBulkService {
  constructor(private prisma: PrismaClient, private notifications: NotificationsService) {}

  /**
   * Normalize a human-readable category string to a valid ComponentCategory enum.
   */
  normalizeCategory(raw: string | undefined): ComponentCategory | null {
    if (!raw) return null;
    const upper = raw.toUpperCase().replace(/[\s-]+/g, '_');
    const validEnums = Object.values(ComponentCategory);
    if (validEnums.includes(upper as ComponentCategory)) return upper as ComponentCategory;

    const map: Record<string, ComponentCategory> = {
      'ELECTRONIC_PASSIVE': 'ELECTRONIC_PASSIVE' as ComponentCategory,
      'ELECTRONIC_ACTIVE': 'ELECTRONIC_ACTIVE' as ComponentCategory,
      'MECHANICAL_TOOLS': 'MECHANICAL_TOOLS' as ComponentCategory,
      'ELECTRONICS_GENERAL_ACCESSORIES': 'ELECTRONICS_GENERAL_ACCESSORIES' as ComponentCategory,
      'ELECTRONICS_TOOLS': 'ELECTRONICS_TOOLS' as ComponentCategory,
      'MECHANICAL_3D_PRINTING': 'MECHANICAL_3D_PRINTING' as ComponentCategory,
      'PACKING_MATERIALS': 'PACKING_MATERIALS' as ComponentCategory,
      'SAFETY_WEARABLE': 'SAFETY_WEARABLE' as ComponentCategory,
      'STATIONARY_OFFICE': 'STATIONARY_OFFICE' as ComponentCategory,
      'CLEANING_ITEMS': 'CLEANING_ITEMS' as ComponentCategory,
      'PCB_STENCILS': 'PCB_STENCILS' as ComponentCategory,
    };
    const normalized = upper.replace(/&/g, '_').replace(/__+/g, '_');
    if (map[normalized]) return map[normalized];

    for (const [key, val] of Object.entries(map)) {
      if (normalized.includes(key.split('_')[0]) && normalized.includes(key.split('_').slice(-1)[0])) return val;
    }
    return null;
  }

  /**
   * Auto-detect component category from name.
   */
  guessCategory(name: string): ComponentCategory {
    const n = name.toLowerCase();
    if (/capacitor|cap |0402|0603|0805|1206|uf|pf|nf/.test(n)) return 'ELECTRONIC_PASSIVE' as ComponentCategory;
    if (/resistor|res |ohm|kohm|mohm/.test(n)) return 'ELECTRONIC_PASSIVE' as ComponentCategory;
    if (/inductor|ferrite|bead|crystal|oscillator/.test(n)) return 'ELECTRONIC_PASSIVE' as ComponentCategory;
    if (/ic |mcu|regulator|ldo|transistor|mosfet|diode|led|driver|sensor|eeprom|flash|adc|dac|amp|op.?amp|comparator/.test(n)) return 'ELECTRONIC_ACTIVE' as ComponentCategory;
    if (/connector|header|pin|usb|rj45|socket|jack|terminal/.test(n)) return 'ELECTRONICS_GENERAL_ACCESSORIES' as ComponentCategory;
    if (/pcb|board|stencil/.test(n)) return 'PCB_STENCILS' as ComponentCategory;
    if (/screw|nut|bolt|washer|standoff|spacer|bracket|enclosure|housing/.test(n)) return 'MECHANICAL_TOOLS' as ComponentCategory;
    return 'ELECTRONIC_PASSIVE' as ComponentCategory;
  }

  /**
   * Detects the delimiter in a CSV header line.
   */
  private detectDelimiter(headerLine: string): string {
    const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0 };
    let inQuotes = false;
    for (const ch of headerLine) {
      if (ch === '"') { inQuotes = !inQuotes; continue; }
      if (!inQuotes && counts[ch] !== undefined) counts[ch]++;
    }
    if (counts['\t'] > counts[','] && counts['\t'] > counts[';']) return '\t';
    if (counts[';'] > counts[',']) return ';';
    return ',';
  }

  /**
   * Parses a CSV/TSV line respecting quoted fields.
   */

  /**
   * Bulk uploads inventory items from a CSV or Excel file.
   */
  /**
   * `onlyRows` / `createAnyway` are the second pass of an upload that hit
   * archived items: the first pass skips those rows and reports them in
   * `archivedMatches`; the clerk picks per row, and "create new anyway" sends
   * the same file back with just those row numbers.
   */
  async bulkUpload(
    currentUser: AuthenticatedUser,
    fileBuffer: Buffer,
    fileName?: string,
    opts: { onlyRows?: number[]; createAnyway?: boolean } = {},
  ) {
    const wanted = opts.onlyRows && opts.onlyRows.length > 0 ? new Set(opts.onlyRows) : null;
    let rows: string[];

    try {
      const isExcel = fileName && /\.(xlsx?|xls)$/i.test(fileName);
      if (isExcel) {
        const wb = XLSX.read(fileBuffer, { type: 'buffer' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const allRows: string[][] = XLSX.utils.sheet_to_json(ws, { header: 1 });

        const knownHeaders = ['name', 'description', 'stock', 'qty', 'quantity', 'category', 'unit', 'location', 'rack', 'container'];
        let headerIdx = 0;
        for (let r = 0; r < Math.min(allRows.length, 10); r++) {
          const row = (allRows[r] || []).map(c => String(c || '').toLowerCase().replace(/\s+/g, ''));
          if (row.some(c => knownHeaders.includes(c))) { headerIdx = r; break; }
        }

        const csvRows = allRows.slice(headerIdx).filter(r => r && r.some(c => c !== null && c !== undefined && String(c).trim() !== ''));
        // Written with full escaping, because it is parsed straight back below.
        // The old version quoted only cells containing a comma and never
        // escaped a quote it wrote, so a cell like `1/4" jack` came back out
        // having swallowed the rest of the line's delimiters.
        rows = csvRows.map((r) => toCsvLine(r));
      } else {
        let text = fileBuffer.toString('utf-8');
        if (text.includes('\ufffd')) {
          text = fileBuffer.toString('latin1');
        }
        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        rows = text.split('\n').filter((r) => r.trim() !== '');
      }
    } catch {
      return { successCount: 0, errors: ['Failed to read file: The file may be corrupt or the format is invalid.'] };
    }

    if (rows.length < 2) return { successCount: 0, errors: ['No data rows found'] };

    if (rows[0].charCodeAt(0) === 0xFEFF) rows[0] = rows[0].slice(1);

    const delimiter = this.detectDelimiter(rows[0]);
    const rawKeys = parseCsvLine(rows[0], delimiter);
    const keys = rawKeys.map((k) => k.toLowerCase().replace(/\s+/g, ''));

    const ALIASES: Record<string, string> = {
      'name': 'name', 'componentname': 'name', 'itemname': 'name', 'component': 'name', 'partname': 'name',
      'description': 'name',
      'category': 'category', 'type': 'category',
      'stock': 'stock', 'qty': 'stock', 'quantity': 'stock', 'count': 'stock', 'physicalstockbalance': 'stock', 'stockbalance': 'stock', 'physicalstock': 'stock',
      'unit': 'unit', 'uom': 'unit',
      'departmentid': 'departmentid', 'department': 'departmentid', 'dept': 'departmentid',
      'rackaddress': 'rackaddress', 'rack': 'rackaddress', 'location': 'rackaddress',
      'containername': 'containername', 'container': 'containername', 'innerloc': 'containername', 'maincontainername': 'containername', 'maincontainer': 'containername',
      'traynumber': 'traynumber', 'tray': 'traynumber', 'innerboxname': 'traynumber', 'innerbox': 'traynumber', 'innerlocation': 'traynumber',
      // 'projects' (plural) is why this feature appeared not to work at all.
      // A spreadsheet headed "Projects" mapped to nothing, so
      // mappedKeys.indexOf('projectid') returned -1, the entire column was
      // ignored, and every row imported with no project attached — silently,
      // with no error and no warning. Inventory reasonably concluded project
      // upload was broken and built a CUSTOM COLUMN literally named "projects"
      // to hold the data instead; 628 values ended up there.
      //
      // Every other field here already accepts the caller's natural wording
      // ('qty'/'quantity'/'count' for stock, 'dept' for department). Projects
      // was the one column that demanded an exact word.
      'projectid': 'projectid', 'project': 'projectid', 'projects': 'projectid',
      'projectname': 'projectid', 'projectnames': 'projectid',
      'value': 'value', 'designator': 'designator', 'remark': 'remark',
      'alternate': 'alternate', 'altqty': 'altqty',
    };

    const mappedKeys = keys.map(k => ALIASES[k] || k);

    if (!mappedKeys.includes('name')) {
      if (mappedKeys.length >= 1) mappedKeys[0] = 'name';
      if (mappedKeys.length >= 2 && !mappedKeys.includes('stock')) {
        const firstDataRow = parseCsvLine(rows[1] || '', delimiter);
        for (let c = 1; c < firstDataRow.length; c++) {
          if (!isNaN(Number(firstDataRow[c])) && firstDataRow[c].trim() !== '') {
            mappedKeys[c] = 'stock';
            break;
          }
        }
      }
    }

    // Fallback department for rows with a blank/unknown department cell. Without
    // it the row persists departmentId: null, which the single-item create path
    // forbids and every dept-scoped view hides (403 on detail, dropped from
    // exports). The ADMIN allowedDepts check below runs first, so this only
    // backfills global importers and never grants an ADMIN an out-of-scope dept.
    const defaultDeptId = currentUser.departmentId
      || (currentUser.adminDepartments?.[0]?.departmentId)
      || null;

    const allProjects = await this.prisma.project.findMany({ select: { id: true, name: true } });
    const allDepartments = await this.prisma.department.findMany({ select: { id: true, name: true } });
    const projectNameMap = new Map(allProjects.map(p => [p.name.toLowerCase(), p.id]));
    const deptNameMap = new Map(allDepartments.map(d => [d.name.toLowerCase(), d.id]));

    // Custom columns previously dropped on the floor: any header on the CSV
    // that isn't in ALIASES is checked against custom-column names. Matches
    // get persisted as `CustomColumnValue` rows alongside the inventory item.
    const customColumns = await this.prisma.customColumn.findMany({ select: { id: true, name: true } });
    const normHeader = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    const customColumnByIndex = new Map<number, { id: string; name: string }>();
    keys.forEach((normalisedKey, idx) => {
      if (ALIASES[normalisedKey]) return; // already a recognised built-in field
      const match = customColumns.find(c => normHeader(c.name) === normalisedKey);
      if (match) customColumnByIndex.set(idx, match);
    });

    const isUUID = (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
    const resolveProject = (val: string): string | null => {
      if (!val) return null;
      if (isUUID(val)) return val;
      return projectNameMap.get(val.toLowerCase()) || null;
    };
    // Resolve a Project cell that may contain multiple projects separated by
    // commas / semicolons / pipes. Names or UUIDs both work. Unknown names
    // are surfaced via `unknownPiecesOut` so the caller can fail the row
    // loudly instead of silently dropping the linkage (the previous
    // behaviour, which turned every typo / missing project into a quiet
    // import with no FK).
    const resolveProjectsMulti = (val: string, unknownPiecesOut?: Set<string>): string[] => {
      if (!val) return [];
      const seen = new Set<string>();
      for (const piece of String(val).split(/[,;|]/)) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        const id = resolveProject(trimmed);
        if (id) seen.add(id);
        else if (unknownPiecesOut) unknownPiecesOut.add(trimmed);
      }
      return [...seen];
    };
    const resolveDepartment = (val: string): string | null => {
      if (!val) return null;
      if (isUUID(val)) return val;
      return deptNameMap.get(val.toLowerCase()) || null;
    };

    let successCount = 0;
    const createdIds: string[] = [];
    const errors: string[] = [];
    const archivedMatches: Array<{ row: number; name: string; stock: number; unit: string; archived: NonNullable<Awaited<ReturnType<typeof findArchivedMatch>>> }> = [];

    // Pre-scan: collect every unique unknown project name referenced anywhere
    // in the file, and the set of row indices that reference at least one of
    // them. We fail those rows hard in the loop below (matching how unknown
    // categories are handled) AND emit a single deduplicated summary line
    // instead of one error per affected row — at 10k rows × 1 typo the
    // per-row pattern would saturate errors[] (capped at 20) and hide every
    // other genuine row error.
    const unknownProjectNames = new Set<string>();
    const rowsWithUnknownProject = new Set<number>();
    const projectColIdx = mappedKeys.indexOf('projectid');
    if (projectColIdx !== -1) {
      for (let i = 1; i < rows.length; i++) {
        if (wanted && !wanted.has(i + 1)) continue;
        const cells = parseCsvLine(rows[i], delimiter);
        const cell = cells[projectColIdx];
        if (!cell) continue;
        const rowUnknowns = new Set<string>();
        resolveProjectsMulti(cell, rowUnknowns);
        if (rowUnknowns.size > 0) {
          rowsWithUnknownProject.add(i);
          for (const name of rowUnknowns) unknownProjectNames.add(name);
        }
      }
    }

    for (let i = 1; i < rows.length; i++) {
     if (wanted && !wanted.has(i + 1)) continue;
     try {
      // Short-circuit rows that the pre-scan flagged as referencing an
      // unknown project. The deduplicated summary added after the loop is
      // the user-facing error — we count the skip silently here.
      if (rowsWithUnknownProject.has(i)) continue;

      const values = parseCsvLine(rows[i], delimiter);
      const item: any = {};
      mappedKeys.forEach((key, idx) => { item[key] = values[idx] || ''; });

      // Normalised on the way in: a spreadsheet cell very often carries a
    // trailing space or a double space from copy-paste, and once stored the
    // name renders identically in HTML while no longer matching what anyone
    // types. See item-name.util.
    const name = normaliseItemName(item.name || item.description || `Row ${i}`);
      if (!name || name === `Row ${i}` && !item.description) {
        errors.push(`Row ${i + 1}: no name`);
        continue;
      }

      const stockNum = Math.max(0, Number(item.stock) || 0);

      let deptId = resolveDepartment(item.departmentid) || null;

      if (currentUser.role === UserRole.ADMIN) {
        const allowedDepts = currentUser.adminDepartments?.map((ad: any) => ad.departmentId) || [];
        if (!allowedDepts.includes(deptId)) {
           if (!deptId && allowedDepts.length > 0) {
              deptId = allowedDepts[0];
           } else {
              errors.push(`Row ${i + 1}: not your department`);
              continue;
           }
        }
      } else if (!deptId) {
        // Global importer roles (SUPER_ADMIN/PROCUREMENT/INVENTORY) have no
        // allowedDepts gate; default a blank/unknown department cell to the
        // importer's own dept rather than persisting a null-department item.
        deptId = defaultDeptId;
      }

      const rackAddress = item.rackaddress || null;
      const containerName = item.containername || null;

      // Category resolution:
      //  - If the row has an explicit `category` column AND it normalises to a valid
      //    enum, use it.
      //  - If the row has an explicit category that does NOT normalise, fail the row
      //    loudly — silently overriding the user's intent via `guessCategory` was the
      //    bug that miscategorised items at scale.
      //  - If the row has no category at all, fall back to `guessCategory(name)`.
      let category: ComponentCategory;
      if (item.category && String(item.category).trim() !== '') {
        const normalized = this.normalizeCategory(item.category);
        if (!normalized || !Object.values(ComponentCategory).includes(normalized)) {
          errors.push(`Row ${i + 1}: unknown category "${item.category}" — supply a valid category or leave blank to auto-classify.`);
          continue;
        }
        category = normalized;
      } else {
        const guessed = this.guessCategory(name);
        category = Object.values(ComponentCategory).includes(guessed) ? guessed : 'ELECTRONIC_PASSIVE' as ComponentCategory;
      }

      // An item with this name already in this department is a RE-UPLOAD, not a
      // new item. Refuse the row and say so.
      //
      // This check did not exist: the importer called create() unconditionally,
      // so uploading the same sheet twice produced two of everything, three
      // times produced three, and nothing anywhere complained. On this instance
      // that reached 163 duplicated names covering 961 of 1,126 rows — one part
      // existed 23 times — and the damage is not cosmetic: stock for a part is
      // split across rows nobody knows are siblings, the picker shows the same
      // name repeatedly with no way to tell them apart, and a request issued
      // against one copy leaves the others looking untouched.
      //
      // Skipped rather than merged on purpose. Whether a repeat upload means
      // "add this stock again" or "I uploaded the wrong file" is the operator's
      // call, not a guess this importer should make silently — adding stock on
      // a mistaken re-upload inflates the catalog just as badly. Stock top-ups
      // have their own paths (receive / adjust).
      //
      // Case- and whitespace-insensitive, because "Antenna" and "antenna " are
      // the same part to everyone except a string comparison.
      const clash = await findItemNameClash(this.prisma, name, deptId);
      if (clash) {
        errors.push(
          `Row ${i + 1}: "${name}" already exists in this department (stock ${Number(clash.stock)}) — skipped. ` +
          `Re-uploading a sheet does not add stock; use Receive or Adjust to change it, or rename this row if it is a different part.`,
        );
        continue;
      }

      // An ARCHIVED item of this name is offered back rather than duplicated —
      // the row is held, not created, and the clerk chooses on screen.
      if (!opts.createAnyway) {
        const archived = await findArchivedMatch(this.prisma, name, deptId);
        if (archived) {
          archivedMatches.push({ row: i + 1, name, stock: stockNum, unit: item.unit ? item.unit.toUpperCase() : 'PCS', archived });
          continue;
        }
      }

      try {
        const projectIds = resolveProjectsMulti(item.projectid);
        // Per-row transaction: the item row, its custom-column values, and the
        // opening-stock audit event now succeed or fail together (previously a
        // bare create could leave a row with no event and a mid-row custom-value
        // failure orphaned a half-imported item). Deliberately per-row, NOT one
        // transaction for the whole file — the upload stays row-tolerant so one
        // bad row is reported and skipped instead of rolling back every good row.
        const created = await this.prisma.$transaction(async (tx) => {
          const row = await tx.inventoryItem.create({
            data: {
              name,
              category,
              stock: stockNum,
              // Seed lifetime-received so the stock↔totals invariant that every
              // other stock-in path maintains also holds for imported rows.
              totalReceived: stockNum,
              unit: item.unit ? item.unit.toUpperCase() : 'PCS',
              departmentId: deptId,
              rackAddress,
              containerName,
              trayNumber: item.traynumber || null,
              status: computeStockStatus(stockNum),
              ...(projectIds.length > 0
                ? { projectLinks: { create: projectIds.map(pid => ({ projectId: pid })) } }
                : {}),
            },
          });

          // Persist any custom-column values present on this row. Empty cells
          // are skipped (no upsert) so a partially-filled column doesn't blank
          // out values pre-existing on the item.
          if (customColumnByIndex.size > 0) {
            for (const [csvIdx, col] of customColumnByIndex) {
              const cell = values[csvIdx];
              if (cell === undefined || cell === null || String(cell).trim() === '') continue;
              await tx.customColumnValue.upsert({
                where: { customColumnId_inventoryItemId: { customColumnId: col.id, inventoryItemId: row.id } },
                update: { value: String(cell) },
                create: { customColumnId: col.id, inventoryItemId: row.id, value: String(cell) },
              });
            }
          }

          // Audit the opening stock as STOCK_IN so item history shows where the
          // imported quantity came from (bulk rows previously appeared with
          // stock but no originating event, breaking the audit trail).
          //
          // No `stockNum > 0` guard any more. An item imported at zero is still
          // an item that arrived on a date, by a route, put there by someone —
          // and skipping it left exactly the rows whose origin is hardest to
          // reconstruct later with no beginning at all. A zero-quantity arrival
          // is honest; an absent one is just a gap.
          await tx.inventoryEvent.create({
            data: {
              inventoryItemId: row.id,
              eventType: InventoryEventType.STOCK_IN,
              quantityChange: stockNum,
              stockAfter: stockNum,
              performedById: currentUser.id,
              source: InventoryEventSource.BULK_UPLOAD,
              notes: stockNum > 0
                ? `Imported from a spreadsheet with ${stockNum} ${row.unit}.`
                : 'Imported from a spreadsheet with no opening stock.',
            },
          });
          return row;
        });

        createdIds.push(created.id);
        successCount++;
      } catch (e: any) {
        errors.push(`Row ${i + 1}: ${e.message?.slice(0, 80)}`);
      }
     } catch (outerErr: any) {
        errors.push(`Row ${i + 1}: skipped — ${(outerErr.message || 'unknown error').slice(0, 60)}`);
     }
    }

    // Prepend the unknown-project summary so it isn't shoved off the end of
    // the errors[] cap and the user sees the data-quality issue first.
    if (unknownProjectNames.size > 0) {
      const namesList = [...unknownProjectNames].sort();
      errors.unshift(
        `Unknown project name${unknownProjectNames.size > 1 ? 's' : ''}: ` +
        `${namesList.join(', ')} — ${rowsWithUnknownProject.size} row(s) skipped. ` +
        `Create the project${unknownProjectNames.size > 1 ? 's' : ''} in Projects first, then re-upload those rows.`
      );
    }

    let batchId: string | null = null;
    if (createdIds.length > 0) {
      const batch = await this.prisma.uploadBatch.create({
        data: { uploadedById: currentUser.id, itemCount: createdIds.length, itemIds: createdIds },
      });
      batchId = batch.id;
    }

    return { successCount, totalRows: rows.length - 1, createdIds, batchId, errors: errors.slice(0, 20), archivedMatches };
  }

  /** Requests still open on these items — what blocks deleting them, with enough to say where to close each. */
  private async openRequestsOn(itemIds: string[]) {
    const rows = await this.prisma.componentRequest.findMany({
      where: { inventoryItemId: { in: itemIds }, status: { in: LIVE_REQUEST_STATUSES } },
      select: {
        serialNo: true, status: true, qtyRequested: true, qtyIssued: true,
        createdBy: { select: { name: true } },
        inventoryItem: { select: { name: true, unit: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    return rows.map((r) => ({
      serialNo: r.serialNo, status: String(r.status),
      qtyRequested: Number(r.qtyRequested), qtyIssued: Number(r.qtyIssued ?? 0),
      unit: r.inventoryItem?.unit ?? null, holder: r.createdBy?.name ?? 'someone', itemName: r.inventoryItem?.name ?? 'This item',
    }));
  }

  /**
   * Archive and unarchive belong to the Inventory desk alone (owner, 28 Oct:
   * "only inventory can do that"). The controller guards say the same; this is
   * the second lock, so a future route or caller cannot reach it with another
   * role by accident.
   */
  private assertInventoryDesk(currentUser: AuthenticatedUser, verb: string) {
    if (currentUser.role !== UserRole.INVENTORY) {
      throw new ForbiddenException(`Only the Inventory team can ${verb} inventory items.`);
    }
  }

  /** Same department rule as delete: global roles anywhere, an admin only in their own departments. */
  private assertItemsInScope(currentUser: AuthenticatedUser, items: { departmentId: string | null }[], verb: string) {
    const GLOBAL: string[] = [UserRole.SUPER_ADMIN, UserRole.INVENTORY, UserRole.PROCUREMENT];
    if (GLOBAL.includes(currentUser.role)) return;
    const allowedDepts = getAdminDepartmentIds(currentUser) ?? [currentUser.departmentId];
    const ownDept = currentUser.departmentId;
    // Org-wide (unassigned) items are outside every department-scoped role.
    if (items.some(i => !i.departmentId || (!allowedDepts.includes(i.departmentId) && i.departmentId !== ownDept))) {
      throw new ForbiddenException(`You cannot ${verb} inventory items outside your department(s).`);
    }
  }

  /** Every request still open on these items, with what archive needs to cancel or describe it. */
  private async openRequestsForArchive(client: any, itemIds: string[]): Promise<ArchiveRequestRow[]> {
    const rows: any[] = await client.componentRequest.findMany({
      where: { inventoryItemId: { in: itemIds }, status: { in: LIVE_REQUEST_STATUSES } },
      select: {
        id: true, serialNo: true, status: true, qtyRequested: true, qtyIssued: true,
        createdById: true, approvedById: true,
        createdBy: { select: { name: true } },
        inventoryItem: { select: { name: true, unit: true } },
        // A nested select is not soft-delete filtered, so deletedAt comes too.
        backorderIndent: { select: { id: true, serialNo: true, deletedAt: true } },
      },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({
      id: r.id, serialNo: r.serialNo, status: String(r.status),
      qtyRequested: Number(r.qtyRequested), qtyIssued: Number(r.qtyIssued ?? 0),
      unit: r.inventoryItem?.unit ?? null, holder: r.createdBy?.name ?? 'someone',
      itemName: r.inventoryItem?.name ?? 'This item',
      createdById: r.createdById as string, approvedById: (r.approvedById ?? null) as string | null,
      backorderIndent: r.backorderIndent && !r.backorderIndent.deletedAt
        ? { id: r.backorderIndent.id as string, serialNo: r.backorderIndent.serialNo as string }
        : null,
    }));
  }

  /**
   * What archiving these items would do, for the confirm dialog: which
   * requests get cancelled (nothing issued yet) and which stay open (the parts
   * are with someone). Read-only.
   */
  async archivePreview(currentUser: AuthenticatedUser, ids: string[]) {
    this.assertInventoryDesk(currentUser, 'archive');
    if (!ids || ids.length === 0) return { items: [], toCancel: [], staysOpen: [] };
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, departmentId: true },
    });
    this.assertItemsInScope(currentUser, items, 'archive');
    const open = await this.openRequestsForArchive(this.prisma, items.map(i => i.id));
    const { toCancel, staysOpen } = splitForArchive(open);
    const strip = ({ createdById, approvedById, backorderIndent, ...r }: (typeof open)[number]) => r;
    return { items: items.map(({ id, name }) => ({ id, name })), toCancel: toCancel.map(strip), staysOpen: staysOpen.map(strip) };
  }

  /**
   * Archive items: they leave the catalogue and every picker, and keep their
   * history (owner, 27 Oct — replaces delete, which refused while anything
   * was open). Requests with nothing issued are cancelled and the people on
   * them told why, so a reason is required whenever there are any. Issued
   * requests stay open; returns and dispositions still work against an
   * archived item because both write it by id.
   */
  async archive(currentUser: AuthenticatedUser, ids: string[], reason?: string) {
    this.assertInventoryDesk(currentUser, 'archive');
    if (!ids || ids.length === 0) return { archivedCount: 0, cancelled: [], staysOpen: [] };
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, departmentId: true },
    });
    if (items.length === 0) return { archivedCount: 0, cancelled: [], staysOpen: [] };
    this.assertItemsInScope(currentUser, items, 'archive');
    const why = (reason ?? '').trim();

    const result = await this.prisma.$transaction(async (tx) => {
      const open = await this.openRequestsForArchive(tx, items.map(i => i.id));
      const { toCancel, staysOpen } = splitForArchive(open);
      if (toCancel.length > 0 && !why) {
        throw new BadRequestException(
          `Give a reason — ${toCancel.length === 1 ? `${toCancel[0].serialNo} has` : `${toCancel.length} requests have`} not been issued yet and will be cancelled, and the people on ${toCancel.length === 1 ? 'it' : 'them'} are told why.`,
        );
      }

      const cancelled: typeof toCancel = [];
      const notices: { userId: string; type: 'WARNING'; title: string; message: string; relatedEntityId: string; relatedEntityType: string }[] = [];
      const now = new Date();
      for (const r of toCancel) {
        // The status and the nothing-issued test go in the WHERE: a request
        // issued between the read above and this write must not be cancelled
        // while the parts are in someone's hands.
        const res = await tx.componentRequest.updateMany({
          // qtyIssued is NULL on a request nothing was ever issued against
          // (both create paths leave it unset), and `lte: 0` never matches NULL.
          where: {
            id: r.id,
            status: { in: ['PENDING', 'APPROVED', 'YET_TO_ISSUE'] as RequestStatus[] },
            OR: [{ qtyIssued: null }, { qtyIssued: { lte: 0 } }],
          },
          data: {
            status: RequestStatus.REJECTED,
            approvedById: currentUser.id,
            approvedAt: now,
            rejectionReason: archiveCancelReason(r.itemName, currentUser.name, why),
            qtyShortfall: 0,
            backorderIndentId: null,
          },
        });
        if (res.count === 0) { staysOpen.push(r); continue; }
        cancelled.push(r);
        await tx.approvalHistory.create({
          data: { entityType: 'REQUEST', entityId: r.id, action: 'REJECTED', performedById: currentUser.id, notes: archiveCancelReason(r.itemName, currentUser.name, why) },
        });
        const about = { serialNo: r.serialNo, itemName: r.itemName, requesterName: r.holder };
        if (r.createdById !== currentUser.id) {
          notices.push({ userId: r.createdById, type: 'WARNING', ...archiveCancelNotice(about, currentUser.name, why, false), relatedEntityId: r.id, relatedEntityType: 'COMPONENT_REQUEST' });
        }
        if (r.approvedById && r.approvedById !== currentUser.id && r.approvedById !== r.createdById && r.status !== 'PENDING') {
          notices.push({ userId: r.approvedById, type: 'WARNING', ...archiveCancelNotice(about, currentUser.name, why, true), relatedEntityId: r.id, relatedEntityType: 'COMPONENT_REQUEST' });
        }
      }
      // A cancelled request may have had a back-order indent raised for it.
      // The owner's call (28 Oct): the indent stays — the part may still be
      // worth buying — but Procurement must hear that the request it was for
      // is gone, or they pay for stock nobody is waiting on. One notice per
      // indent (it can carry several requests), to every active buyer.
      const byIndent = groupBackordersForNotice(cancelled);
      if (byIndent.length > 0) {
        const buyers = await tx.user.findMany({
          where: { role: UserRole.PROCUREMENT, isActive: true },
          select: { id: true },
        });
        for (const g of byIndent) {
          const notice = archiveBackorderNotice(g, currentUser.name, why);
          for (const b of buyers) {
            if (b.id === currentUser.id) continue;
            notices.push({ userId: b.id, type: 'WARNING', ...notice, relatedEntityId: g.indentId, relatedEntityType: 'INDENT' });
          }
        }
      }
      if (notices.length > 0) await this.notifications.createManyNotifications(notices, tx);

      // Soft delete — the middleware turns this into deletedAt = now().
      const archived = await tx.inventoryItem.deleteMany({ where: { id: { in: items.map(i => i.id) } } });
      return { archivedCount: archived.count, cancelled: cancelled.map(r => r.serialNo), staysOpen: staysOpen.map(r => r.serialNo) };
    });

    await this.notifyInventoryRemoval(currentUser, items, 'archived');
    return result;
  }

  /**
   * Bring one archived item back, optionally with stock that just arrived —
   * what Add Item and Bulk Upload offer instead of a duplicate row.
   */
  async unarchive(currentUser: AuthenticatedUser, id: string, addStock = 0, source: 'MANUAL_ADD' | 'BULK_UPLOAD' = 'MANUAL_ADD') {
    this.assertInventoryDesk(currentUser, 'unarchive');
    const qty = Number(addStock) || 0;
    if (qty < 0) throw new BadRequestException('Stock to add cannot be negative.');
    // An undone upload is not an archived item — see uploadUndoneAt.
    const item = await this.prisma.inventoryItem.findFirst({
      where: { id, deletedAt: { not: null }, uploadUndoneAt: null },
      select: { id: true, name: true, departmentId: true, unit: true },
    });
    if (!item) throw new NotFoundException('That item is not archived any more — refresh the list.');
    this.assertItemsInScope(currentUser, [item], 'unarchive');
    await this.assertNoLiveTwin(item);

    return this.prisma.$transaction(async (tx) => {
      // updateMany is filtered by the soft-delete middleware, so the archived
      // row is addressed with `update` (by id), which is not.
      let row = await tx.inventoryItem.update({
        where: { id: item.id },
        data: { deletedAt: null, ...(qty > 0 ? { stock: { increment: qty }, totalReceived: { increment: qty } } : {}) },
      });
      if (qty > 0) {
        row = await tx.inventoryItem.update({ where: { id: item.id }, data: { status: computeStockStatus(Number(row.stock)) } });
        await tx.inventoryEvent.create({
          data: {
            inventoryItemId: item.id,
            eventType: InventoryEventType.STOCK_IN,
            quantityChange: qty,
            stockAfter: Number(row.stock),
            performedById: currentUser.id,
            source: source === 'BULK_UPLOAD' ? InventoryEventSource.BULK_UPLOAD : InventoryEventSource.MANUAL_ADD,
            notes: `Unarchived with ${qty} ${row.unit} added.`,
          },
        });
      }
      return row;
    });
  }

  /**
   * A live item with the same name in the same department makes an unarchive
   * impossible — the partial unique index would refuse it with a bare 500.
   * Say which one instead.
   */
  private async assertNoLiveTwin(item: { id: string; name: string; departmentId: string | null }) {
    const twin = await findItemNameClash(this.prisma, item.name, item.departmentId, item.id);
    if (twin) {
      throw new ConflictException(
        `"${twin.name}" is already in the inventory list in this department (stock ${Number(twin.stock)} ${twin.unit}) — use that one, or rename it first.`,
      );
    }
  }

  /**
   * Tell the department admins when inventory disappears from their department.
   *
   * Archive and undoUploadBatch can clear dozens of rows at once, and said
   * nothing at all — an admin would just find items missing with no way to know
   * who removed them or when. Deletion is soft (restorable from the Deleted
   * items panel), so the message points there rather than sounding terminal.
   *
   * Scoped to the affected departments, not org-wide: a Software admin does not
   * need a ping every time Electronics tidies its shelves.
   *
   * Best-effort — a notification must never fail the deletion that succeeded.
   */
  private async notifyInventoryRemoval(
    currentUser: AuthenticatedUser,
    items: { id: string; departmentId?: string | null }[],
    whatHappened: string,
    // An undone upload is not in Archived items, so it must not point there.
    canUnarchive = true,
  ): Promise<void> {
    try {
      const deptIds = [...new Set(items.map((i) => i.departmentId).filter((d): d is string => !!d))];
      if (deptIds.length === 0) return;
      const admins = await this.prisma.adminDepartment.findMany({
        where: { departmentId: { in: deptIds } },
        select: { userId: true },
      });
      const recipients = [...new Set(admins.map((a) => a.userId))].filter((id) => id !== currentUser.id);
      if (recipients.length === 0) return;

      const count = items.length;
      await this.prisma.notification.createMany({
        data: recipients.map((userId) => ({
          userId,
          type: 'WARNING' as const,
          title: `${count} inventory item${count === 1 ? '' : 's'} ${whatHappened}`,
          message: `${currentUser.name} ${whatHappened} ${count} item${count === 1 ? '' : 's'} in your department.${canUnarchive ? ' Inventory can unarchive them from "Archived items".' : ''}`,
          relatedEntityType: 'INVENTORY_ITEM',
        })),
      });
    } catch (e) {
      console.error('[InventoryBulkService.notifyInventoryRemoval] failed:', e);
    }
  }

  /**
   * Restore archived inventory items — the undo for archive.
   *
   * Archive never actually removes the row (InventoryItem is in
   * SOFT_DELETE_MODELS, so the Prisma middleware rewrites the delete into
   * `deletedAt = now()`). This flips it back, which is why the inventory team
   * can walk back a wrongly-added item instead of living with it.
   *
   * Same department check as archive, deliberately: being allowed to see the
   * recycle bin must not let anyone pull an item back into a department they
   * couldn't have archived from in the first place.
   */
  async bulkRestore(currentUser: AuthenticatedUser, ids: string[]) {
    this.assertInventoryDesk(currentUser, 'unarchive');
    if (!ids || ids.length === 0) return { restoredCount: 0 };

    // `deletedAt: { not: null }` both targets the deleted rows AND suppresses
    // the middleware's `deletedAt: null` filter, which would otherwise match
    // nothing here. Rows an "Undo upload" took back are not in Archived items
    // and do not come back through it.
    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: ids }, deletedAt: { not: null }, uploadUndoneAt: null },
      select: { id: true, name: true, departmentId: true },
    });
    if (items.length === 0) return { restoredCount: 0 };

    this.assertItemsInScope(currentUser, items, 'unarchive');
    // Two archived copies of one name in the same department each pass the
    // live-twin check on their own, then collide with each other on the
    // unique index and fail the whole set with a bare 500. Refuse up front
    // and say which.
    const clash = findSameNameInSet(items);
    if (clash) {
      throw new ConflictException(
        `"${clash.name}" is selected ${clash.count} times in the same department — only one can be live. Unarchive one of them, then merge or rename.`,
      );
    }
    for (const i of items) await this.assertNoLiveTwin(i);

    const result = await this.prisma.inventoryItem.updateMany({
      where: { id: { in: items.map(i => i.id) }, deletedAt: { not: null } },
      data: { deletedAt: null },
    });
    return { restoredCount: result.count };
  }

  /**
   * Returns recent upload batches.
   */
  async getUploadHistory(currentUser: AuthenticatedUser) {
    const where: any = {};
    if (currentUser.role !== 'SUPER_ADMIN') where.uploadedById = currentUser.id;
    return this.prisma.uploadBatch.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 20,
      include: { uploadedBy: { select: { id: true, name: true } } },
    });
  }

  /**
   * Undoes a specific upload batch -- deletes all items from that batch.
   */
  async undoUploadBatch(currentUser: AuthenticatedUser, batchId: string) {
    const batch = await this.prisma.uploadBatch.findUnique({ where: { id: batchId } });
    if (!batch) throw new NotFoundException('Upload batch not found');
    if (currentUser.role !== 'SUPER_ADMIN' && batch.uploadedById !== currentUser.id) {
      throw new ForbiddenException('You can only undo your own uploads');
    }

    const open = await this.openRequestsOn(batch.itemIds);
    if (open.length > 0) throw new BadRequestException(openRequestsRefusal('undo this upload', open));

    // Capture the departments BEFORE the delete — afterwards the rows are
    // soft-deleted and the normal reads filter them out.
    const batchItems = await this.prisma.inventoryItem.findMany({
      where: { id: { in: batch.itemIds } },
      select: { id: true, departmentId: true },
    });
    // Soft-deleted AND stamped as undone (owner, 28 Oct: an undone upload
    // counts as never created). The stamp is what keeps these rows out of
    // Archived items and stops a re-upload of the same sheet being offered
    // "unarchive + add" against them. `deletedAt: null` in the where lets the
    // updateMany through the middleware without matching rows already gone.
    const now = new Date();
    const deleted = await this.prisma.inventoryItem.updateMany({
      where: { id: { in: batch.itemIds }, deletedAt: null },
      data: { deletedAt: now, uploadUndoneAt: now },
    });
    await this.notifyInventoryRemoval(currentUser, batchItems, 'removed from the inventory list (upload undone)', false);
    await this.prisma.uploadBatch.delete({ where: { id: batchId } });
    return { deletedCount: deleted.count, batchId };
  }
}

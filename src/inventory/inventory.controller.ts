import { Controller, Get, Post, Delete, Body, Patch, Param, Query, UseGuards, UseInterceptors, UploadedFile, BadRequestException, Res } from '@nestjs/common';
import { Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { ExportsService } from '../exports/exports.service';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { InventoryService } from './inventory.service';
import { InventoryBulkService } from './inventory-bulk.service';
import { InventoryRestoreService } from './inventory-restore.service';
import { InventoryStockService } from './inventory-stock.service';
import { InventoryEventService } from './inventory-event.service';
import { CustomColumnService } from './custom-column.service';
import { CategorySettingsService } from './category-settings.service';
import { InventoryAllocationService } from './inventory-allocation.service';
import {
  CreateInventoryDto,
  UpdateInventoryDto,
  AdjustStockDto,
  BulkUpdateDto,
  SetAllotmentDto,
  MoveAllotmentDto,
  ReceiveIndentDto,
  CreateCustomColumnDto,
  UpdateCustomColumnDto,
} from './dto';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, ComponentCategory, InventoryEventType, ItemDisposition, InventoryEventSource } from '@prisma/client';
import { parseEnumParam } from '../common/utils/enum-param.util';
import { parseTake } from '../common/utils/page-size.util';
import { BulkSetSharedDto, MergeItemsDto, SetCustomColumnValuesDto } from './dto';

// Same 5 MB cap as Bulk Upload; .xlsx only, because the restore reads the
// download's sheets (Components, Allotments, Info) and a CSV has one.
const RESTORE_UPLOAD = {
  storage: memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req: any, file: Express.Multer.File, cb: (e: Error | null, ok: boolean) => void) => {
    if (!/\.xlsx$/i.test(file.originalname)) cb(new BadRequestException('Upload the .xlsx file made by the Download button.'), false);
    else cb(null, true);
  },
};

@Controller('inventory')
@UseGuards(JwtAuthGuard, RolesGuard)
export class InventoryController {
  constructor(
    private readonly inventoryService: InventoryService,
    private readonly inventoryBulkService: InventoryBulkService,
    private readonly inventoryStockService: InventoryStockService,
    private readonly inventoryEventService: InventoryEventService,
    private readonly customColumnService: CustomColumnService,
    private readonly categorySettingsService: CategorySettingsService,
    private readonly allocation: InventoryAllocationService,
    private readonly exportsService: ExportsService,
    private readonly restoreService: InventoryRestoreService,
  ) {}

  // --- Category Settings (drives indent tech-approval gating) ---
  @Get('category-settings')
  listCategorySettings() {
    return this.categorySettingsService.listAll();
  }

  @Patch('category-settings/:category')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  updateCategorySetting(
    @Param('category') category: string,
    @Body('needsApproval') needsApproval: boolean,
  ) {
    return this.categorySettingsService.setNeedsApproval(category, !!needsApproval);
  }

  // Bulk-flip the isShared flag on many items at once (from the inventory table's bulk-select toolbar).
  @Post('bulk-set-shared')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  bulkSetShared(
    @CurrentUser() user: any,
    @Body() body: BulkSetSharedDto,
  ) {
    return this.inventoryService.bulkSetShared(user, body.itemIds, body.isShared);
  }

  // Generic bulk update — change any allow-listed field across many items at once.
  @Post('bulk-update')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  bulkUpdate(
    @CurrentUser() user: any,
    @Body() body: BulkUpdateDto,
  ) {
    return this.inventoryService.bulkUpdate(user, body.itemIds, body.data || {});
  }

  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY)
  create(@CurrentUser() user: any, @Body() createDto: CreateInventoryDto) {
    return this.inventoryService.create(user, createDto);
  }

  @Post('bulk')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB max
    fileFilter: (req, file, cb) => {
      if (!file.originalname.match(/\.(csv|xlsx|xls)$/i)) {
        cb(new BadRequestException('Only CSV and Excel files are allowed'), false);
      } else {
        cb(null, true);
      }
    },
  }))
  bulkUpload(
    @CurrentUser() user: any,
    @UploadedFile() file: Express.Multer.File,
    // Multipart fields arrive as strings: "4,9,12" and "true".
    @Body('onlyRows') onlyRows?: string,
    @Body('createAnyway') createAnyway?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded');
    if (!file.buffer) throw new BadRequestException('File buffer is empty — try re-uploading');
    const rows = (onlyRows || '').split(',').map((n) => Number(n.trim())).filter((n) => Number.isInteger(n) && n > 1);
    return this.inventoryBulkService.bulkUpload(user, file.buffer, file.originalname, {
      onlyRows: rows, createAnyway: createAnyway === 'true',
    });
  }

  // Restore from a Component Database download — see InventoryRestoreService.
  // Inventory only: the Super Admin's whole-database restore is a different
  // tool on a different page. Preview changes nothing; apply re-reads the
  // same file and writes only what was ticked.
  @Post('restore/preview')
  @Roles(UserRole.INVENTORY)
  @UseInterceptors(FileInterceptor('file', RESTORE_UPLOAD))
  restorePreview(@UploadedFile() file: Express.Multer.File) {
    if (!file?.buffer) throw new BadRequestException('No file uploaded');
    return this.restoreService.preview(file.buffer, file.originalname);
  }

  @Post('restore/apply')
  @Roles(UserRole.INVENTORY)
  @UseInterceptors(FileInterceptor('file', RESTORE_UPLOAD))
  restoreApply(@CurrentUser() user: any, @UploadedFile() file: Express.Multer.File, @Body('decisions') decisions: string) {
    if (!file?.buffer) throw new BadRequestException('No file uploaded');
    let parsed: any;
    try { parsed = JSON.parse(decisions || '{}'); } catch { throw new BadRequestException('Could not read your choices — try again.'); }
    return this.restoreService.apply(user, file.buffer, file.originalname, parsed);
  }

  // Archive — the item leaves the list and every picker, keeping its history.
  // Preview says which open requests would be cancelled (nothing issued yet)
  // and which stay open; archive needs a reason whenever any are cancelled.
  // Inventory only (owner, 28 Oct): retiring a part from the store is the
  // store's decision, not an admin's. The service checks the role again.
  @Post('archive/preview')
  @Roles(UserRole.INVENTORY)
  archivePreview(@CurrentUser() user: any, @Body('ids') ids: string[]) {
    return this.inventoryBulkService.archivePreview(user, Array.isArray(ids) ? ids : []);
  }

  @Post('archive')
  @Roles(UserRole.INVENTORY)
  archive(@CurrentUser() user: any, @Body('ids') ids: string[], @Body('reason') reason?: string) {
    return this.inventoryBulkService.archive(user, Array.isArray(ids) ? ids : [], typeof reason === 'string' ? reason : undefined);
  }

  // Unarchive one item, optionally adding stock — what Add Item and Bulk
  // Upload offer instead of creating a second row with the same name.
  // Inventory only, like archive: the other roles that can add items are told
  // the archived one exists and may create a new row, but not bring it back.
  @Post(':id/unarchive')
  @Roles(UserRole.INVENTORY)
  unarchive(@CurrentUser() user: any, @Param('id') id: string, @Body('addStock') addStock?: number, @Body('source') source?: string) {
    return this.inventoryBulkService.unarchive(user, id, Number(addStock) || 0, source === 'BULK_UPLOAD' ? 'BULK_UPLOAD' : 'MANUAL_ADD');
  }

  // Merge dupe rows into a canonical row — preserves stock + history, deletes
  // the shells. Used to clean up duplicate-name groups surfaced on the inventory
  // page.
  // Unarchive from the Archived items list. Inventory only, the same as
  // archive and single unarchive.
  @Post('bulk-restore')
  @Roles(UserRole.INVENTORY)
  bulkRestore(@CurrentUser() user: any, @Body('ids') ids: string[]) {
    return this.inventoryBulkService.bulkRestore(user, ids);
  }

  @Post(':id/merge')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  mergeDuplicates(
    @CurrentUser() user: any,
    @Param('id') canonicalId: string,
    @Body() body: MergeItemsDto,
  ) {
    // Runtime gate — the TS union restricts callers at compile time but
    // anything can hit the API. Reject unknown values explicitly rather than
    // silently falling through to the default behaviour.
    const mode = body.stockMode;
    if (mode !== undefined && mode !== 'sum' && mode !== 'keep') {
      throw new BadRequestException('stockMode must be "sum" or "keep".');
    }
    return this.inventoryService.mergeDuplicates(user, canonicalId, body.duplicateIds, mode);
  }

  @Get('upload-history')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  getUploadHistory(@CurrentUser() user: any) {
    return this.inventoryBulkService.getUploadHistory(user);
  }

  @Post('undo-batch/:batchId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  undoBatch(@CurrentUser() user: any, @Param('batchId') batchId: string) {
    return this.inventoryBulkService.undoUploadBatch(user, batchId);
  }

  @Post('custom-columns')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  createCustomColumn(@CurrentUser() user: any, @Body() body: CreateCustomColumnDto) {
    return this.customColumnService.create(user, body);
  }

  @Patch('custom-columns/:columnId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  updateCustomColumn(@CurrentUser() user: any, @Param('columnId') columnId: string, @Body() body: UpdateCustomColumnDto) {
    return this.customColumnService.updateColumn(user, columnId, body);
  }

  @Get('custom-columns')
  getCustomColumns(@CurrentUser() user: any) {
    return this.customColumnService.findAll(user);
  }

  @Delete('custom-columns/:columnId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  deleteCustomColumn(@CurrentUser() user: any, @Param('columnId') columnId: string) {
    return this.customColumnService.delete(user, columnId);
  }

  @Post('custom-columns/:columnId/values')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  setCustomColumnValues(@CurrentUser() user: any, @Param('columnId') columnId: string, @Body() body: SetCustomColumnValuesDto) {
    return this.customColumnService.setValues(user, columnId, body.values);
  }

  @Get('dashboard/stats')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  getDashboardStats() {
    return this.inventoryEventService.getDashboardStats();
  }

  /**
   * The audit trail as CSV, rendered server-side.
   *
   * Declared BEFORE `@Get('events')` so the static path is not captured by it.
   *
   * The page used to build this itself by asking the list endpoint for
   * `take=10000` and serialising in the browser — which quietly became a
   * partial export as the table grew. This refuses an over-large range and
   * says how many rows it covers, instead of returning a plausible file that
   * is mostly missing.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  /**
   * The Component Database as a spreadsheet.
   *
   * Declared before `@Get(':id')` so "export" is not captured as an item id.
   *
   * Runs the SAME findAll the table runs, with the same query string, so the
   * file matches the filtered screen the user is looking at — including the
   * department scoping, which is what stops this becoming a way to read
   * another department's shelf. `take` is overridden rather than accepted
   * from the caller: the page sends its page size, and an export that
   * silently stopped at 25 rows would be worse than one that refused.
   */
  @Get('export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.PROCUREMENT)
  async exportComponents(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Query() query: Record<string, string>,
  ) {
    const customFilters: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) {
      if (k.startsWith('custom_') && v) customFilters[k.slice('custom_'.length)] = v;
    }
    const { items } = await this.inventoryService.findAll(user, {
      departmentId: query.departmentId,
      category: parseEnumParam(query.category, ComponentCategory, 'category'),
      status: query.status,
      search: query.search,
      name: query.name, unit: query.unit, rack: query.rack, container: query.container, tray: query.tray,
      projectId: query.projectId,
      orderBy: query.orderBy,
      updatedFrom: query.updatedFrom, updatedTo: query.updatedTo,
      customFilters,
      take: 10_000,
      skip: 0,
    } as any);

    // Column names come from the columns this user can actually see, so an
    // export never leaks a private custom column's heading.
    const customColumns = await this.customColumnService.findAll(user);
    // Named in the file's Info sheet, so a restore from a filtered download
    // can say it does not cover the whole shelf.
    const FILTER_LABELS: Record<string, string> = {
      departmentId: 'department', category: 'category', status: 'stock status', search: 'search',
      name: 'item', unit: 'unit', rack: 'rack', container: 'container', tray: 'tray', projectId: 'project',
      updatedFrom: 'edited from', updatedTo: 'edited to',
    };
    const applied = [
      ...Object.entries(FILTER_LABELS).filter(([k]) => query[k]).map(([k, label]) => `${label}: ${query[k]}`),
      ...(Object.keys(customFilters).length > 0 ? [`custom column filters`] : []),
    ];
    const out = this.exportsService.buildInventoryWorkbook(
      items,
      (customColumns ?? []).map((c: any) => ({ id: c.id, name: c.name })),
      { downloadedBy: user?.name, filters: applied.join(', ') || 'none' },
    );
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.send(out.body);
  }

  @Get('events/export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  async exportEvents(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Query('eventType') eventType?: string,
    @Query('source') source?: string,
    @Query('disposition') disposition?: string,
    @Query('inventoryItemId') inventoryItemId?: string,
    @Query('componentRequestId') componentRequestId?: string,
    @Query('performedById') performedById?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('search') search?: string,
    @Query('itemName') itemName?: string,
    @Query('requestSerial') requestSerial?: string,
    @Query('requestedById') requestedById?: string,
    @Query('notes') notes?: string,
  ) {
    const out = await this.exportsService.exportInventoryEvents(user, {
      from, to,
      eventType: parseEnumParam(eventType, InventoryEventType, 'eventType'),
      source: parseEnumParam(source, InventoryEventSource, 'source'),
      disposition: parseEnumParam(disposition, ItemDisposition, 'disposition'),
      inventoryItemId, componentRequestId, performedById, search,
      itemName, requestSerial, requestedById, notes,
    });
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.send(out.body);
  }

  /**
   * Option lists for the audit trail's Item / Request / Requested by / Notes
   * column filters. Same roles as the list it serves.
   */
  @Get('events/filter-options')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  getEventFilterOptions() {
    return this.inventoryEventService.getEventFilterOptions();
  }

  @Get('events')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  getEvents(
    // Same runtime enum guard as findAll below — both land straight in a
    // Prisma `where`, so an unvalidated string would 500.
    @Query('eventType') eventType?: string,
    @Query('inventoryItemId') inventoryItemId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('performedById') performedById?: string,
    @Query('componentRequestId') componentRequestId?: string,
    @Query('source') source?: string,
    @Query('disposition') disposition?: string,
    @Query('search') search?: string,
    @Query('itemName') itemName?: string,
    @Query('requestSerial') requestSerial?: string,
    @Query('requestedById') requestedById?: string,
    @Query('notes') notes?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.inventoryEventService.getEvents({
      eventType: parseEnumParam(eventType, InventoryEventType, 'eventType'),
      inventoryItemId, from, to, performedById, componentRequestId,
      source: parseEnumParam(source, InventoryEventSource, 'source'),
      disposition: parseEnumParam(disposition, ItemDisposition, 'disposition'),
      search, itemName, requestSerial, requestedById, notes,
      take: parseTake(take),
      skip: skip ? parseInt(skip) : undefined,
    });
  }

  @Post(':id/adjust')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  adjust(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AdjustStockDto,
  ) {
    return this.inventoryStockService.adjustStock(user, id, body.quantityChange, body.reason, body.fromProjectId);
  }

  @Post('receive-indent')
  @Roles(UserRole.SUPER_ADMIN, UserRole.INVENTORY)
  receiveIndent(
    @CurrentUser() user: any,
    @Body() body: ReceiveIndentDto,
  ) {
    return this.inventoryStockService.receiveFromIndent(user, body.indentId, body.items, body.vendorName, body.archived ?? 'ask');
  }

  @Get()
  findAll(@CurrentUser() user: any, @Query() query: Record<string, string>) {
    const {
      departmentId, category, status, search, take, skip,
      name, unit, rack, container, tray, projectId, orderBy, ids,
      updatedFrom, updatedTo,
    } = query;
    // Dynamic custom-column filters arrive as `custom_<columnId>=<value>`.
    const customFilters: Record<string, string> = {};
    for (const [k, v] of Object.entries(query)) {
      if (k.startsWith('custom_') && v) customFilters[k.slice('custom_'.length)] = v;
    }
    return this.inventoryService.findAll(user, {
      departmentId,
      // Raw string off the wire — validate against the Prisma enum so a bad
      // `?category=` is a 400 rather than a Prisma 500. (`status` deliberately
      // stays lenient: InventoryService.normalizeStatusFilter accepts the
      // frontend's available/low/out aliases and ignores anything it doesn't
      // recognise.)
      category: parseEnumParam(category, ComponentCategory, 'category'),
      status, search,
      take: parseTake(take),
      skip: skip ? parseInt(skip) : undefined,
      name, unit, rack, container, tray, projectId, orderBy,
      updatedFrom, updatedTo,
      ids: ids ? ids.split(',').filter(Boolean) : undefined,
      customFilters: Object.keys(customFilters).length > 0 ? customFilters : undefined,
    });
  }

  /**
   * Complete scoped item list for pickers (Request Component, receive-goods
   * matcher, dashboards). Declared before `:id` so the literal path isn't
   * captured as an id.
   *
   * Distinct from `GET /` on purpose: that one is a paginated table read that
   * caps at 200 rows ordered by name, and callers who wanted "everything"
   * silently got the alphabetical first page.
   */
  @Get('options')
  findOptions(
    @CurrentUser() user: any,
    @Query('search') search?: string,
    @Query('take') take?: string,
  ) {
    return this.inventoryService.findOptions(user, search, take ? Number(take) : undefined);
  }

  // Duplicate-name detection (same normalised name in the same department).
  // Server-side group-by so the page never loads the whole inventory to find
  // dupes. Declared before `:id` so the literal path isn't captured as an id.
  @Get('duplicates')
  findDuplicates(@CurrentUser() user: any) {
    return this.inventoryService.findDuplicates(user);
  }

  // Distinct values for the table's column-filter dropdowns (unit/rack/
  // container/tray/projects/custom). Keeps filters fully populated under
  // server-side pagination. Declared before `:id` for the same reason.
  @Get('filter-options')
  findFilterOptions(@CurrentUser() user: any) {
    return this.inventoryService.findFilterOptions(user);
  }

  // Recycle bin — soft-deleted inventory items, newest deletion first.
  //
  // A separate route rather than an `?includeDeleted=` flag on the list above,
  // for two reasons: the main list is open to every authenticated role and must
  // never be able to surface deleted rows, and a dedicated route can carry its
  // own @Roles guard. Declared before `:id` so "deleted" isn't captured as an id.
  @Get('deleted')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  findDeleted(@CurrentUser() user: any, @Query() query: Record<string, string>) {
    const { search, take, skip } = query;
    return this.inventoryService.findAll(user, {
      deletedOnly: true,
      search,
      take: parseTake(take),
      skip: skip ? parseInt(skip) : undefined,
    });
  }

  // ---- Project stock allotment (the Allot Items page) --------------------
  // All declared before `:id` so "allotments" is not captured as an item id.

  /**
   * The Allot Items page. `tab=allotted` lists (item, project) reservations;
   * `tab=unallotted` lists items with stock still free. An item with a partial
   * split appears in both — see InventoryAllocationService.list().
   */
  @Get('allotments')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.MANAGER, UserRole.PROCUREMENT)
  listAllotments(@CurrentUser() user: any, @Query() query: Record<string, string>) {
    const tab = query.tab === 'unallotted' ? 'unallotted' : 'allotted';
    return this.allocation.list(user, {
      tab,
      search: query.search,
      projectId: query.projectId,
      itemName: query.itemName,
      qtyBand: query.qtyBand,
      stockBand: query.stockBand,
      location: { rack: query.rack, container: query.container, tray: query.tray },
      take: query.take ? parseInt(query.take, 10) : undefined,
      skip: query.skip ? parseInt(query.skip, 10) : undefined,
    });
  }

  /** Dropdown contents for the Allot Items column filters. */
  @Get('allotments/filter-options')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.MANAGER, UserRole.PROCUREMENT)
  allotmentFilterOptions(@CurrentUser() user: any, @Query('tab') tab?: string) {
    return this.allocation.filterOptions(user, tab === 'unallotted' ? 'unallotted' : 'allotted');
  }

  /** Integrity check: reservations must never exceed stock. Empty when healthy. */
  @Get('allotments/verify')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  verifyAllotments() {
    return this.allocation.verify();
  }

  /** One item's full split: total, per project, and what is left unallotted. */
  @Get('allotments/:itemId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.MANAGER, UserRole.PROCUREMENT)
  itemAllotment(@CurrentUser() user: any, @Param('itemId') itemId: string) {
    return this.allocation.breakdown(user, itemId);
  }

  /**
   * Set one project's allotment to an absolute quantity (0 clears it).
   * Absolute, not a delta — the page shows the current number, and a delta
   * would double-apply on a retry or an impatient double-click.
   */
  @Patch('allotments/:itemId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  setAllotment(@CurrentUser() user: any, @Param('itemId') itemId: string, @Body() body: SetAllotmentDto) {
    // Forward only the location keys the request actually carried, so a
    // quantity-only edit does not read as "clear the location".
    const location: Record<string, string | null | undefined> = {};
    for (const k of ['rackAddress', 'containerName', 'trayNumber'] as const) {
      if (k in body) location[k] = body[k];
    }
    return this.allocation.setAllotment(user, itemId, body.projectId, body.allottedQty, location);
  }

  /**
   * Move part of one project's allotment to another project (or to the
   * unallotted pool, `toProjectId: null`) in one transaction. Relative, unlike
   * the PATCH above: the donor gives up `qty` only if it still holds that
   * much, so a stale screen cannot overwrite another clerk's change.
   */
  @Post('allotments/:itemId/move')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  moveAllotment(@CurrentUser() user: any, @Param('itemId') itemId: string, @Body() body: MoveAllotmentDto) {
    return this.allocation.moveAllotment(user, itemId, body.fromProjectId, body.toProjectId ?? null, body.qty);
  }

  @Get(':id')
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.inventoryService.findOne(user, id);
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.INVENTORY)
  update(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() updateDto: UpdateInventoryDto,
  ) {
    return this.inventoryService.update(user, id, updateDto);
  }
}

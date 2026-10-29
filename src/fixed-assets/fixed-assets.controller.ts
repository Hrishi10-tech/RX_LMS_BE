import { Controller, Get, Post, Patch, Delete, Param, Body, Query, Res, UseGuards, UseInterceptors, UploadedFile, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { FixedAssetsService } from './fixed-assets.service';
import { DepreciationService } from '../depreciation/depreciation.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, AssetCategory, AssetCondition } from '@prisma/client';
import { parseEnumParam } from '../common/utils/enum-param.util';
import { parseTake } from '../common/utils/page-size.util';
import { TransferAssetDto, DisposeAssetDto, OpeningDepreciationDto, AssetMaintenanceDto, CreateFixedAssetDto, UpdateFixedAssetDto } from './dto';

// Access model for Fixed Assets:
//   - INVENTORY: full operational access (day-to-day asset stewardship —
//     who has it, what condition, photos, maintenance, custodian transfers)
//   - FINANCE: full access too (book-value / depreciation / write-off work
//     lives with finance; they need the same surface inventory has)
//   - ASSOCIATE_FINANCE: READ-ONLY (audit visibility for finance assistants
//     who shouldn't be modifying records)
//   - ADMIN: full access to assets in their dept scope (existing)
//   - SUPER_ADMIN: full (existing)
//   - PROCUREMENT: read access (so they know what's already in service
//     before sourcing a duplicate)
const RW_ROLES = [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.FINANCE] as const;
const READ_ROLES = [UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT] as const;

@Controller('fixed-assets')
@UseGuards(JwtAuthGuard, RolesGuard)
export class FixedAssetsController {
  constructor(
    private readonly service: FixedAssetsService,
    // Disposal and opening balances are book-value work, so the maths lives in
    // DepreciationService; this controller only owns the route. FixedAssetsModule
    // already imports DepreciationModule (it uses getDefaultsPayloadForCategory
    // at asset creation), so nothing new is wired up here.
    private readonly depreciation: DepreciationService,
  ) {}

  @Post()
  @Roles(...RW_ROLES)
  create(@CurrentUser() user: any, @Body() body: CreateFixedAssetDto) {
    return this.service.create(user, body);
  }

  // Dashboard tile — total assets + tangible/intangible split + value
  // totals + ownership + by-company breakdown. Read-only, no mutations.
  // Same read-role allow-list as the rest of the page.
  @Get('stats')
  @Roles(...READ_ROLES)
  getStats(@CurrentUser() user: any) {
    return this.service.getStats(user);
  }
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })

  @Get('export')
  @Roles(...READ_ROLES)
  async exportCsv(
    @CurrentUser() user: any,
    @Res() res: Response,
    // Query params are raw strings at runtime — validate against the real
    // Prisma enums here so a typo'd filter is a 400, not a Prisma 500.
    @Query('category') category?: string,
    @Query('condition') condition?: string,
    @Query('location') location?: string,
    @Query('locationId') locationId?: string,
    // The page sends `search` with its other filters, but this handler never
    // declared it — so an export taken from a searched table silently returned
    // the UNFILTERED set. findAll already understands it; only the passthrough
    // was missing.
    @Query('search') search?: string,
  ) {
    const csv = await this.service.exportCsv(user, {
      category: parseEnumParam(category, AssetCategory, 'category'),
      condition: parseEnumParam(condition, AssetCondition, 'condition'),
      location,
      locationId,
      search,
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename=fixed-assets-${new Date().toISOString().split('T')[0]}.csv`);
    res.send(csv);
  }

  @Get()
  @Roles(...READ_ROLES)
  findAll(
    @CurrentUser() user: any,
    // Same runtime enum guard as /fixed-assets/export above.
    @Query('category') category?: string,
    @Query('condition') condition?: string,
    @Query('location') location?: string,
    @Query('locationId') locationId?: string,
    @Query('departmentId') departmentId?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.service.findAll(user, {
      category: parseEnumParam(category, AssetCategory, 'category'),
      condition: parseEnumParam(condition, AssetCondition, 'condition'),
      location, locationId, departmentId, search,
      take: parseTake(take),
      skip: skip ? parseInt(skip) : undefined,
    });
  }

  @Get(':id')
  @Roles(...READ_ROLES)
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.service.findOne(id, user);
  }

  @Patch(':id')
  @Roles(...RW_ROLES)
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateFixedAssetDto) {
    return this.service.update(user, id, body);
  }

  /**
   * Photo endpoints (Step 2). Multipart upload on POST, signed-URL list on GET,
   * key-targeted delete on DELETE. The DELETE intentionally uses a query
   * parameter for the key because storage keys contain `/` which would clash
   * with the route parser if put in the path.
   */
  @Post(':id/photos')
  @Roles(...RW_ROLES)
  @UseInterceptors(FileInterceptor('file', {
    // Memory storage so we can hand the buffer to the StorageService adapter,
    // which routes to either local disk or S3 based on env. 10MB cap matches
    // the service-level guard (defense in depth — multer can fail-fast before
    // we even allocate the buffer past this size).
    limits: { fileSize: 10 * 1024 * 1024 },
  }))
  uploadPhoto(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('No file uploaded — make sure the form field is named "file".');
    return this.service.addPhoto(user, id, {
      buffer: file.buffer,
      mimetype: file.mimetype,
      originalname: file.originalname,
      size: file.size,
    });
  }

  @Delete(':id/photos')
  @Roles(...RW_ROLES)
  removePhoto(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('key') key: string,
  ) {
    return this.service.removePhoto(user, id, key);
  }

  @Get(':id/photos')
  @Roles(...READ_ROLES)
  listPhotos(@CurrentUser() user: any, @Param('id') id: string) {
    return this.service.getPhotos(id, user);
  }

  /**
   * Video endpoints — same pattern as photos but with a bigger multer
   * cap (100 MB) and a MIME whitelist that only accepts mp4/webm/quicktime
   * so the gallery's HTML5 <video> tag can render them natively.
   */
  @Post(':id/videos')
  @Roles(...RW_ROLES)
  @UseInterceptors(FileInterceptor('file', {
    limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB — matches service-side guard
  }))
  uploadVideo(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('No file uploaded — make sure the form field is named "file".');
    return this.service.addVideo(user, id, {
      buffer: file.buffer,
      mimetype: file.mimetype,
      originalname: file.originalname,
      size: file.size,
    });
  }

  @Delete(':id/videos')
  @Roles(...RW_ROLES)
  removeVideo(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('key') key: string,
  ) {
    return this.service.removeVideo(user, id, key);
  }

  @Get(':id/videos')
  @Roles(...READ_ROLES)
  listVideos(@CurrentUser() user: any, @Param('id') id: string) {
    return this.service.getVideos(id, user);
  }

  /**
   * Asset event history (Step 3). Returns the timeline of mutations on this
   * asset (create, update, custodian transfer, condition change, photo
   * add/remove) for the History modal. Same roles that can read the asset
   * detail can read its history.
   */
  @Get(':id/history')
  @Roles(...READ_ROLES)
  getHistory(@CurrentUser() user: any, @Param('id') id: string) {
    return this.service.getHistory(id, user);
  }

  /**
   * Explicit custodian transfer (Step 4). Dedicated endpoint so the audit
   * log carries a "transferred" event (not a generic UPDATED) and both old
   * + new custodians get notified. Generic PATCH on custodianId still works
   * for backward compat but doesn't fire the notifications.
   */
  @Post(':id/transfer')
  @Roles(...RW_ROLES)
  transferCustodian(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: TransferAssetDto,
  ) {
    return this.service.transferCustodian(user, id, body.newCustodianId, body.reason);
  }

  /**
   * Dispose of an asset — sold, scrapped or written off.
   *
   * A dedicated action rather than `PATCH { condition: 'DISPOSED' }` because
   * three things have to happen atomically: depreciation is brought up to the
   * disposal month, the book value is snapshot, and the gain/loss is computed
   * against it. Setting the condition by hand did none of that, and left the
   * asset still depreciating.
   *
   * Delegates to DepreciationService, which owns the book-value maths.
   */
  @Post(':id/dispose')
  @Roles(...RW_ROLES)
  dispose(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: DisposeAssetDto,
  ) {
    return this.depreciation.disposeAsset(user, id, body || {});
  }

  /**
   * Record depreciation an asset accrued BEFORE this system existed.
   *
   * For assets bought before go-live, which otherwise sit in the register at
   * full cost with nothing accumulated. Set once per asset, and only while it
   * has no posted periods — see the service for why editing `currentValue`
   * alone doesn't work (the catch-up loop would re-post the history on top).
   */
  @Post(':id/opening-depreciation')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  setOpeningDepreciation(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: OpeningDepreciationDto,
  ) {
    return this.depreciation.setOpeningBalance(user, id, body);
  }

  /** Step 8: log maintenance done. Advances nextMaintenanceDueAt if interval is set. */
  @Post(':id/maintenance')
  @Roles(...RW_ROLES)
  logMaintenance(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AssetMaintenanceDto,
  ) {
    return this.service.logMaintenance(user, id, body || {});
  }

  /** Step 8: maintenance history for an asset. */
  @Get(':id/maintenance')
  @Roles(...READ_ROLES)
  getMaintenance(@CurrentUser() user: any, @Param('id') id: string) {
    return this.service.getMaintenanceLog(id, user);
  }

  /** Step 7: PNG QR code for the asset (encodes the asset's detail URL). */
  @Get(':id/qr.png')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT, UserRole.MANAGER, UserRole.USER, UserRole.LAB)
  async getQr(@CurrentUser() user: any, @Param('id') id: string, @Res() res: Response) {
    const png = await this.service.generateQrPng(id, user);
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(png);
  }
}

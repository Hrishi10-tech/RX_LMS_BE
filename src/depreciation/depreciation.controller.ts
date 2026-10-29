import { Controller, Get, Post, Put, Body, Param, Query, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { Response } from 'express';
import { DepreciationService } from './depreciation.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, AssetCategory } from '@prisma/client';
import { PostDepreciationDto, UpsertCategoryDefaultDto, SetDepreciationConfigDto } from './dto';

/**
 * Depreciation endpoints — Finance / Super-admin only for mutations,
 * read-only access extended to Associate Finance (audit visibility).
 *
 * Routes:
 *   POST /depreciation/post                      — manual posting (Finance)
 *   GET  /depreciation/preview/:assetId          — next-period projection
 *   GET  /depreciation/assets/:assetId/entries   — full timeline
 *   GET  /depreciation/dashboard                 — FY totals tile
 *   GET  /depreciation/category-defaults         — list per-category settings
 *   PUT  /depreciation/category-defaults/:cat    — upsert one category
 */
@Controller('depreciation')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DepreciationController {
  constructor(private readonly service: DepreciationService) {}

  // Manual posting — Finance hits this from the "Post depreciation now"
  // button. Idempotent; safe to click twice. Defaults to closing the
  // PREVIOUS month (most common use-case at month-start).
  @Post('post')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  postPeriod(@Body() body: PostDepreciationDto, @CurrentUser() user: any) {
    const asOf = body?.asOf ? new Date(body.asOf) : undefined;
    return this.service.postPeriod(asOf, user.id);
  }

  /**
   * Repair assets created while the category-defaults table was empty, and so
   * carrying no depreciation configuration at all — those assets are skipped
   * forever by the posting filter, so seeding the defaults alone doesn't help
   * them.
   *
   * DRY RUN BY DEFAULT: pass `?apply=true` to actually write. It only ever
   * fills fields that are NULL, so an asset Finance has already configured (or
   * deliberately set to `NONE`) is untouched, and re-running is harmless.
   */
  @Post('backfill-defaults')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  backfillDefaults(@Query('apply') apply: string, @CurrentUser() user: any) {
    return this.service.backfillMissingDefaults(user?.id ?? null, apply !== 'true');
  }

  /**
   * The master on/off switch.
   *
   * Readable by the whole finance side so the dashboard can show its state;
   * writable by FINANCE, SUPER_ADMIN **and ASSOCIATE_FINANCE**. AF is included
   * because the toggle was asked for on the Associate Finance dashboard too —
   * worth knowing that AF is deliberately read-only for money elsewhere in
   * this app (see SubscriptionsController), so this is the one financial
   * control it can operate. Narrow the @Roles here if that turns out to be
   * wrong.
   */
  @Get('config')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  getConfig() {
    return this.service.getConfig();
  }

  @Put('config')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  setConfig(@Body() body: SetDepreciationConfigDto, @CurrentUser() user: any) {
    return this.service.setConfig(user, body.enabled, body.note);
  }

  /**
   * The depreciation schedule as a CSV file — what an accountant asks for.
   * Same role set as the read endpoints: this exports numbers, it changes
   * nothing.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get('export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  async exportSchedule(
    @Query('from') from: string,
    @Query('to') to: string,
    @Res() res: Response,
  ) {
    const csv = await this.service.exportScheduleCsv({ from, to });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=depreciation-schedule-${new Date().toISOString().split('T')[0]}.csv`,
    );
    res.send(csv);
  }

  // Read-only — accessible to Associate Finance too.
  @Get('preview/:assetId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  preview(@Param('assetId') assetId: string) {
    return this.service.previewForAsset(assetId);
  }

  @Get('assets/:assetId/entries')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  entries(@Param('assetId') assetId: string) {
    return this.service.getEntries(assetId);
  }

  @Get('dashboard')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  dashboard() {
    return this.service.getDashboardTotals();
  }

  @Get('category-defaults')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  listDefaults() {
    return this.service.listCategoryDefaults();
  }

  // Only Finance + Super-Admin can change defaults. ASSOCIATE_FINANCE
  // sees the list (read-only) but cannot mutate.
  @Put('category-defaults/:category')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE)
  upsertDefault(
    @Param('category') category: AssetCategory,
    @Body() body: UpsertCategoryDefaultDto,
  ) {
    return this.service.upsertCategoryDefault(category, body);
  }
}

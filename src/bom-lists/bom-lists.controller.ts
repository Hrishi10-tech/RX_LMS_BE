import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, Res, NotFoundException, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { Response } from 'express';
import { BomListStatus, UserRole } from '@prisma/client';
import { BomListsService } from './bom-lists.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { CurrentUser, Roles } from '../common/decorators';
import { ExportsService, ExportFormat, SingleFormat, BomDateField } from '../exports/exports.service';
import { parseEnumParam, parseEnumCsvParam } from '../common/utils/enum-param.util';
import {
  CreateBomListDto,
  UpdateBomListDto,
  AddBomListItemsDto,
  UpdateBomListItemDto,
  CreateBomListCustomItemDto,
  UpdateBomListCustomItemDto,
  ReviewBomLinesDto,
} from './dto';
import { parseTake } from '../common/utils/page-size.util';
import { ApproveBomStageDto, RejectBomDto, ReturnForRevisionDto, ReturnRoutedForRevisionDto, ReRaiseRequestDto } from './dto';

// `?take=&skip=` for the history lists. The service clamps both (default 50,
// max 200), so junk here just falls back to the first page.
const pageParams = (take?: string, skip?: string) => ({
  take: parseTake(take),
  skip: skip ? parseInt(skip, 10) : undefined,
});

@Controller('bom-lists')
@UseGuards(JwtAuthGuard, RolesGuard)
export class BomListsController {
  constructor(
    private readonly bomLists: BomListsService,
    private readonly exportsService: ExportsService,
  ) {}

  /**
   * "Have I already got this part on a BOM that has not been decided yet?"
   *
   * Two-segment path so it cannot be shadowed by `@Get(':id')`. Creator-scoped
   * in the service, so no extra role gate is needed beyond being signed in —
   * it can only ever report the caller's own lists.
   */
  @Get('open-for-item/:inventoryItemId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  openForItem(
    @CurrentUser() user: any,
    @Param('inventoryItemId') inventoryItemId: string,
  ) {
    return this.bomLists.openListsContainingItem(user, inventoryItemId);
  }

  @Get()
  findAll(
    @CurrentUser() user: any,
    // Raw string at runtime — validate against the Prisma enum so an unknown
    // `?status=` is a 400 instead of a PrismaClientValidationError 500. Matches
    // how `format` is already rejected on the export below.
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.bomLists.findAll(user, {
      status: parseEnumParam(status, BomListStatus, 'status'),
      search,
      take: parseTake(take),
      skip: skip ? parseInt(skip, 10) : undefined,
    });
  }

  /**
   * Bulk BOM-list export (CSV / list-PDF / detailed-PDF). Scoped to the
   * caller's own BOMs (createdById) inside the service — the "My BOM Lists"
   * surface — so it can never leak another requester's BOM. Declared BEFORE
   * `:id` so the static `/export` path isn't swallowed by the param matcher.
   * No @Roles: any authenticated raiser exports only what they raised.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get('export')
  async export(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Query('format') format: ExportFormat,
    @Query('from') from: string,
    @Query('till') till: string,
    @Query('dateField') dateField: BomDateField = 'created',
    @Query('status') status?: string,
    @Query('excludeStatus') excludeStatus?: string,
    @Query('includeDeleted') includeDeleted?: string,
  ) {
    if (!from || !till) {
      throw new BadRequestException('from + till date range is required.');
    }
    const out = await this.exportsService.exportBomLists(user, {
      format, from, till, dateField,
      // Same enum guard as findAll — these feed the export's Prisma WHERE via
      // applyStatusAndDeletedScope. (`dateField` is validated inside
      // ExportsService, next to the column lookup it feeds.)
      status: parseEnumCsvParam(status, BomListStatus, 'status'),
      excludeStatus: parseEnumCsvParam(excludeStatus, BomListStatus, 'excludeStatus'),
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
    });
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  // ---- BOM Batches (inventory clerk view) ---------------------------------
  // NOTE: declared BEFORE the `:id` routes so the static `/batches/...`
  // paths don't get swallowed by the `@Get(':id')` matcher.

  // ---- Approval queue ------------------------------------------------------
  // BOM approval is a single stage, so there's one queue: every SUBMITTED
  // BOM awaiting its one manager/admin sign-off. The role guard allows
  // manager/admin/super-admin; the service does the within-queue scope check
  // (creator-link / dept-link). Returns `{ items: [...] }` for the frontend.

  @Get('approvals/manager')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  approvalsManager(@CurrentUser() user: any) {
    return this.bomLists.findApprovalQueue(user);
  }

  // Integer-only sibling of approvals/manager for the sidebar red dot. Kept
  // separate (and lean) so the badge poll never drags the full queue payload.
  // Same role guard + within-queue scoping as the list endpoint.
  @Get('approvals/manager/count')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  async approvalsManagerCount(@CurrentUser() user: any) {
    return { count: await this.bomLists.countApprovalQueue(user) };
  }

  // Decided-BOM history (routed / rejected / mid-route) — the audit
  // counterpart of the live queue, same role-scoping. Drives the "BOM
  // History" button on the approver console; each row opens the read-only
  // slip + its per-version Timeline. Returns `{ items: [...], total }`, one
  // page at a time (`?take=` default 50, max 200; `?skip=`).
  @Get('approvals/manager/history')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  approvalsManagerHistory(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.bomLists.findApprovalHistory(user, pageParams(take, skip));
  }

  // Creator-facing "my decided BOMs" history (routed / rejected / mid-route),
  // scoped to the caller's own BOMs. Powers the History button on the BOM
  // Lists page; each row opens the editor + its per-version Timeline. No
  // @Roles — any authenticated creator sees only their own (createdById scope).
  // Declared before `:id` so it isn't swallowed by the param matcher.
  @Get('history/mine')
  myHistory(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.bomLists.findMyHistory(user, pageParams(take, skip));
  }

  @Get('batches/active')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  batchesActive(@CurrentUser() user: any) {
    return this.bomLists.findActiveBatches(user);
  }

  @Get('batches/history')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  batchesHistory(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.bomLists.findHistoryBatches(user, pageParams(take, skip));
  }

  @Get('batches/:id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  batchDetail(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.findBatchDetail(user, id);
  }

  @Get(':id')
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.findOne(user, id);
  }

  /**
   * Single-BOM slip download — the printable PDF slip or the itemised CSV
   * for one BOM. We fetch through `bomLists.findOne` first so the richer
   * assertCanView check (creator / RP / dept-admin / manager-of-creator /
   * inventory / super-admin) gates the download exactly like viewing the
   * BOM does — then hand the already-loaded record to the render-only
   * ExportsService method (no second fetch, no shape drift). Two-segment
   * path → never collides with the `:id` matcher.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get(':id/export')
  async exportOne(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Param('id') id: string,
    @Query('format') format: SingleFormat = 'pdf',
  ) {
    if (format !== 'pdf' && format !== 'csv') {
      throw new BadRequestException("format must be 'pdf' or 'csv'.");
    }
    const list = await this.bomLists.findOne(user, id);
    if (!list) throw new NotFoundException('BOM not found or not visible to you.');
    const out = await this.exportsService.renderBomSlip(user, list, format);
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  /**
   * Audit timeline for a single BOM. Append-only event log; one row per
   * state transition or items edit. Drives the Timeline drawer.
   */
  @Get(':id/timeline')
  timeline(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.findTimeline(user, id);
  }

  /**
   * Version list for the BOM (v1..current). Drives the version dropdown on
   * the approval slip — each row flags whether it's the live current version,
   * carries a sealed snapshot (renderable), or predates snapshots (timeline
   * jump). Two-segment path → never collides with the `:id` matcher.
   */
  @Get(':id/versions')
  versions(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.findVersions(user, id);
  }

  /**
   * Full sealed snapshot of one past version — the frozen, read-only row set
   * the dropdown renders. 404s for the live version (read the BOM) or a
   * never-snapshotted version (pre-feature bounce → use the timeline).
   */
  @Get(':id/versions/:version')
  versionSnapshot(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('version') version: string,
  ) {
    return this.bomLists.findVersionSnapshot(user, id, Number(version));
  }

  // Who can raise a BOM: regular requesters (USER, LAB) and the approval
  // roles that can also raise their own (MANAGER, ADMIN — an admin can raise
  // a BOM/request/indent; a SUPER_ADMIN cannot, and FINANCE never raises).
  @Post()
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.USER, UserRole.LAB)
  create(@CurrentUser() user: any, @Body() dto: CreateBomListDto) {
    return this.bomLists.create(user, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: UpdateBomListDto) {
    return this.bomLists.update(user, id, dto);
  }

  @Delete(':id')
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.remove(user, id);
  }

  @Post(':id/items')
  addItems(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: AddBomListItemsDto) {
    return this.bomLists.addItems(user, id, dto);
  }

  @Patch(':id/items/:itemId')
  updateItem(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateBomListItemDto,
  ) {
    return this.bomLists.updateItem(user, id, itemId, dto);
  }

  @Delete(':id/items/:itemId')
  removeItem(@CurrentUser() user: any, @Param('id') id: string, @Param('itemId') itemId: string) {
    return this.bomLists.removeItem(user, id, itemId);
  }

  /**
   * Per-line review: tick a subset of catalog `items` and/or `customItems`
   * and approve / reject just those (reason required on reject). Same
   * authorised set + within-queue scoping as the whole-BOM approve. The BOM
   * stays SUBMITTED — the final `/approve/manager` is what routes it, and
   * routing skips any line left REJECTED here.
   */
  @Post(':id/items/review')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  reviewLines(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: ReviewBomLinesDto) {
    return this.bomLists.reviewLines(user, id, dto);
  }

  // ---- Custom items (procurement-bound, user-typed lines) -----------------

  @Post(':id/custom-items')
  addCustomItem(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: CreateBomListCustomItemDto,
  ) {
    return this.bomLists.addCustomItem(user, id, dto);
  }

  @Patch(':id/custom-items/:customItemId')
  updateCustomItem(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('customItemId') customItemId: string,
    @Body() dto: UpdateBomListCustomItemDto,
  ) {
    return this.bomLists.updateCustomItem(user, id, customItemId, dto);
  }

  @Delete(':id/custom-items/:customItemId')
  removeCustomItem(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('customItemId') customItemId: string,
  ) {
    return this.bomLists.removeCustomItem(user, id, customItemId);
  }

  // Same raiser set as create(): a MANAGER/ADMIN submitting their own BOM
  // gets the self-exempt fast-path in the service; USER/LAB go to the queue.
  @Post(':id/submit')
  @Roles(UserRole.MANAGER, UserRole.ADMIN, UserRole.USER, UserRole.LAB)
  submit(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.submit(user, id);
  }

  /**
   * Recall a SUBMITTED BOM back to DRAFT so the requester can edit before
   * any reviewer acts. Deferred-split architecture means SUBMITTED has no
   * spawned downstream artefacts yet — recall just flips status back.
   * Once anything past SUBMITTED, the requester has to wait it out or
   * ask the reviewer to reject so they can resubmit.
   */
  @Post(':id/recall')
  recall(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.recall(user, id);
  }

  /**
   * Revise a ROUTED BOM — pull it back to DRAFT for one more edit cycle,
   * allowed until procurement's quote is done (see service.isRevisable). Unlike
   * recall (which acts on a SUBMITTED BOM with no downstream artefacts yet),
   * revise tears down the spawned indent + un-issued in-stock requests, bumps
   * the version, and inherits the original approval so the next submit routes
   * immediately with no re-approval. Owner/admin only — enforced in the
   * service via assertOwnerOrAdmin, so no @Roles (same as recall).
   */
  @Post(':id/revise')
  revise(@CurrentUser() user: any, @Param('id') id: string) {
    return this.bomLists.revise(user, id);
  }

  // ---- Approval ------------------------------------------------------------
  // Single stage: one manager/admin sign-off clears the whole BOM and routes
  // it in the same transaction. The route keeps its `/approve/manager` path
  // (no frontend churn) but there is no tech/CEO stage at the BOM level — any
  // spawned indent carries its own tech/CEO gates through the normal cycle.

  /**
   * Approve a SUBMITTED BOM. Authorised: creator's manager, a dept admin on
   * the BOM's department, or SUPER_ADMIN (the service enforces the link
   * check + rejects self-approval). Routes the BOM in the same transaction.
   */
  @Post(':id/approve/manager')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  approve(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ApproveBomStageDto = {},
  ) {
    return this.bomLists.approve(user, id, body?.notes, body?.reviewerEdits);
  }

  /**
   * Reject the BOM's single approval — terminally closes the whole BOM (status
   * REJECTED, reason on record). Use it for a BOM that shouldn't exist
   * (duplicate, mistaken submission, against policy), NOT for one that needs
   * fixing — that's what return-for-revision is for. Same authorised set as
   * approve (manager/admin/super-admin; the service enforces the link check).
   * Only a SUBMITTED BOM can be rejected. Reason is required (the creator sees
   * it in their notification).
   */
  @Post(':id/reject')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  reject(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: RejectBomDto,
  ) {
    return this.bomLists.reject(user, id, body?.reason);
  }

  /**
   * Send a SUBMITTED BOM back to its creator to revise the rejected lines —
   * the "fix it" fork opposite approve()'s "proceed to procurement". Requires
   * ≥1 rejected line; flips the BOM to DRAFT (per-line verdicts preserved so
   * the editor shows the creator what to fix) and notifies them. Same
   * authorised set as approve/reject. Optional note rides the timeline +
   * notification alongside the per-line reasons.
   */
  @Post(':id/return-for-revision')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  returnForRevision(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ReturnForRevisionDto = {},
  ) {
    return this.bomLists.returnForRevision(user, id, body?.note, body?.reviewerEdits);
  }

  /**
   * Indent-layer "send the whole BOM back to the requester" — the GO-BACK fork
   * of the spawned indent's per-line review. Bounces a ROUTED BOM to DRAFT as a
   * new version, tears down the pending indent + in-stock requests (like revise)
   * but clears the manager sign-off so the resubmit re-enters FULL approval.
   * Requires ≥1 rejected indent line. Same authorised set as approve/reject;
   * the service enforces assertCanApprove + the revisable window. Optional note
   * rides the timeline + notification alongside the rejected-line reasons.
   */
  @Post(':id/return-routed-for-revision')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  returnRoutedForRevision(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ReturnRoutedForRevisionDto = {},
  ) {
    return this.bomLists.returnRoutedBomForRevision(user, id, body?.note);
  }

  /**
   * Revoke a BOM's approval — the approver's undo. Flips a still-revisable
   * ROUTED BOM back to SUBMITTED (re-enters the approval queue), tearing down
   * the spawned indent + un-issued in-stock requests. No body. Same authorised
   * set as approve/reject; the service enforces assertCanApprove + the window.
   */
  @Post(':id/revoke-approval')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER)
  revokeApproval(
    @CurrentUser() user: any,
    @Param('id') id: string,
  ) {
    return this.bomLists.revokeApproval(user, id);
  }

  /**
   * Re-raise a single rejected (or otherwise closed) ComponentRequest that
   * was spawned from this BOM. Caller can tweak the qty + supply a reason
   * for the manager. Used when the original rejection was over a fixable
   * detail (wrong count, wrong spec) rather than an outright "no".
   */
  @Post(':id/requests/:reqId/re-raise')
  reraise(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('reqId') reqId: string,
    @Body() body: ReRaiseRequestDto,
  ) {
    return this.bomLists.reraiseRequest(user, id, reqId, body);
  }
}

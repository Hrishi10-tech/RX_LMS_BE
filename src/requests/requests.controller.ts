import { Controller, Get, Post, Body, Patch, Delete, Param, Query, UseGuards, Res, BadRequestException, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import * as path from 'path';
import { looksLikeImageOrVideo, IMAGE_VIDEO_HEAD_BYTES } from '../common/utils/upload-signature.util';
import { storedFilesEngine, sendStoredFile, deleteStoredFile, storedKey, uploadedHead } from '../storage/stored-files';
import { Response } from 'express';
import { RequestsService } from './requests.service';
import { RequestReturnService } from './request-return.service';
import { RequestExtensionService } from './request-extension.service';
import { ApproveRequestDto, BulkDispositionDto, BulkIssueDto, CreateExtensionDto, CreateRequestDto, IssueRequestDto, RejectExtensionDto, ReturnRequestDto, ReviseRequestDto, UpdateDispositionDto, UpdateRequestDto } from './dto';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, RequestStatus, Nature, ItemDisposition } from '@prisma/client';
import { parseEnumParam, parseEnumCsvParam } from '../common/utils/enum-param.util';
import { ExportsService, ExportFormat, RequestDateField, SingleFormat, parseExportWho } from '../exports/exports.service';
import { BulkInitiateReturnDto, InitiateReturnDto, CancelReturnDto } from './dto';

// Component-request attachments live beside the other uploads, on the same
// persisted volume. `safeUploadFilename` strips path-traversal, null-byte and
// reserved-name payloads before the name ever reaches the filesystem.
// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const requestAttachmentStorage = storedFilesEngine('component-requests');

@Controller('requests')
@UseGuards(JwtAuthGuard, RolesGuard)
export class RequestsController {
  constructor(
    private readonly requestsService: RequestsService,
    private readonly requestReturnService: RequestReturnService,
    private readonly requestExtensionService: RequestExtensionService,
    private readonly exportsService: ExportsService,
  ) {}

  /**
   * Audit-grade component-request export. Same shape as the /indents/export
   * endpoint — see that for the full justification of server-side
   * rendering, role scoping, and the format/dateField vocab.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get('export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.ASSOCIATE_FINANCE)
  async exportRequests(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Query('format') format: ExportFormat,
    @Query('from') from: string,
    @Query('till') till: string,
    @Query('dateField') dateField: RequestDateField = 'created',
    // Optional scope — supplied by the caller (History surfaces pass a terminal
    // status set + opt-in withdrawn; operational/finance mounts pass nothing →
    // endpoint behaves exactly as before). Same vocab as findAll above.
    @Query('status') status?: string,
    @Query('excludeStatus') excludeStatus?: string,
    @Query('includeDeleted') includeDeleted?: string,
    // 'mine' / 'team' — set by My I/P Requests and Team Approvals.
    @Query('who') who?: string,
  ) {
    if (!from || !till) {
      // BadRequestException, not NotFoundException: a missing query param is a
      // malformed request, not a missing resource. 404 made a client that forgot
      // ?from/?till look identical to a dead route. (bom-lists.controller already
      // had this right — these two were copy-paste drift.)
      throw new BadRequestException('from + till date range is required.');
    }
    const out = await this.exportsService.exportRequests(user, {
      format, from, till, dateField,
      // Same enum guard as findAll — these land in the export's Prisma WHERE
      // via applyStatusAndDeletedScope, so an unknown value would 500.
      // (`dateField` is validated inside ExportsService, next to the column
      // lookup it feeds.)
      status: parseEnumCsvParam(status, RequestStatus, 'status'),
      excludeStatus: parseEnumCsvParam(excludeStatus, RequestStatus, 'excludeStatus'),
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      who: parseExportWho(who),
    });
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  // PROCUREMENT / FINANCE / ASSOCIATE_FINANCE / INVENTORY are org-wide roles
  // (they span all departments) and can raise component requests too — same
  // as the standard USER flow. They see the full catalog via the global-role
  // visibility in requests.service.assertItemRequestable. An explicit @Roles is
  // still required: without one the class-level RolesGuard returns true (no
  // requiredRoles set), which would let ANY authenticated user raise requests.
  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  create(@CurrentUser() user: any, @Body() dto: CreateRequestDto) {
    return this.requestsService.create(user, dto);
  }

  @Get()
  findAll(
    @CurrentUser() user: any,
    // status/excludeStatus/disposition/excludeDisposition each accept a single
    // value OR a comma-separated set; every element is checked against the
    // Prisma enum here so an unknown value is a 400 instead of reaching
    // Prisma as a raw string (which 500s).
    @Query('status') status?: string,
    @Query('excludeStatus') excludeStatus?: string,
    @Query('disposition') disposition?: string,
    @Query('excludeDisposition') excludeDisposition?: string,
    @Query('departmentId') departmentId?: string,
    @Query('nature') nature?: string,
    @Query('inventoryItemId') inventoryItemId?: string,
    @Query('createdByMe') createdByMe?: string,
    @Query('teamScope') teamScope?: string,
    @Query('labId') labId?: string,
    // Returns desk: "awaiting return" = an explicitly-raised return of any
    // nature, OR a TEMPORARY loan still out. Excludes PERMANENT long-term
    // loans, which aren't chased on a schedule. See findAll for the predicate.
    @Query('awaitingReturn') awaitingReturn?: string,
    // Issue Slips tabs: 'active' = in hand, not handover-confirmed;
    // 'history' = confirmed or finished with. Not expressible via `status`
    // alone because a confirmed row keeps its IN_USE status.
    @Query('issueSlip') issueSlip?: string,
    @Query('search') search?: string,
    @Query('includeDeleted') includeDeleted?: string,
    // Approvals page history: requests not spawned from a BOM.
    @Query('regularOnly') regularOnly?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.requestsService.findAll(user, {
      status: parseEnumCsvParam(status, RequestStatus, 'status') as RequestStatus | undefined,
      excludeStatus: parseEnumCsvParam(excludeStatus, RequestStatus, 'excludeStatus'),
      disposition: parseEnumCsvParam(disposition, ItemDisposition, 'disposition'),
      excludeDisposition: parseEnumCsvParam(excludeDisposition, ItemDisposition, 'excludeDisposition'),
      departmentId,
      nature: parseEnumParam(nature, Nature, 'nature'),
      search, inventoryItemId,
      // Approvals page — self + RP only.
      createdByMe: createdByMe === 'true' || createdByMe === '1',
      // Team Approvals page — direct reports only.
      teamScope: teamScope === 'true' || teamScope === '1',
      labId: labId || undefined,
      awaitingReturn: awaitingReturn === 'true' || awaitingReturn === '1',
      issueSlip: issueSlip === 'active' || issueSlip === 'history' ? issueSlip : undefined,
      // History views — also return soft-deleted (withdrawn) rows, marked.
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      regularOnly: regularOnly === 'true' || regularOnly === '1',
      take: take ? Math.min(parseInt(take), 200) : undefined,
      skip: skip ? parseInt(skip) : undefined,
    });
  }

  // Sidebar badge counts — integers (pending I/P requests / open issue
  // slips / pending approvals / pending team approvals / pending returns),
  // scoped exactly like findAll. Replaces the sidebar's old full-list pulls of /requests +
  // /requests/team-approvals. No @Roles (mirrors findAll): any authenticated
  // caller may ask; the scope is enforced in-service. Static path declared
  // before the `:id` PATCH routes below.
  @Get('badge-counts')
  getBadgeCounts(@CurrentUser() user: any) {
    return this.requestsService.getBadgeCounts(user);
  }

  // Component requests that a MANAGER in the admin's department(s) has acted on.
  // Lets an admin audit their managers' approval decisions in one place without
  // having to scroll through global request lists. ADMIN-only because the
  // department-scope check is built around an admin's `adminDepartments` set.
  @Get('manager-approvals')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  managerApprovals(
    @CurrentUser() user: any,
    @Query('status') status?: string,
    @Query('managerId') managerId?: string,
  ) {
    return this.requestsService.listManagerApprovals(user, {
      status: parseEnumParam(status, RequestStatus, 'status'),
      managerId,
    });
  }

  // Manager-facing audit of their team's request activity. Mirrors the
  // admin endpoint above but with the inverse lens: USER raises, MANAGER
  // (or higher) decides. Scope = users linked to the caller via ManagerUser.
  @Get('team-approvals')
  // FINANCE: Associate Finance's requests (Finance is their manager).
  @Roles(UserRole.SUPER_ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  teamApprovals(
    @CurrentUser() user: any,
    @Query('status') status?: string,
    @Query('managerId') managerId?: string,
  ) {
    return this.requestsService.listTeamApprovals(user, {
      status: parseEnumParam(status, RequestStatus, 'status'),
      managerId,
    });
  }

  // SUPER_ADMIN-only org-wide audit: every component-request decision
  // by every approver in every department. The widest possible lens.
  @Get('all-approvals')
  @Roles(UserRole.SUPER_ADMIN)
  allApprovals(
    @CurrentUser() user: any,
    @Query('status') status?: string,
    @Query('approverId') approverId?: string,
    @Query('departmentId') departmentId?: string,
  ) {
    return this.requestsService.listAllApprovals(user, {
      status: parseEnumParam(status, RequestStatus, 'status'),
      approverId, departmentId,
    });
  }

  // Request Track timeline — ApprovalHistory rows for this request. Declared
  // before `@Get(':id')` so the literal `timeline` segment isn't swallowed as
  // an id. No @Roles (mirrors findAll): scope is enforced in-service via
  // assertRequestVisible (dept ∪ self ∪ responsible-person ∪ team-manager).
  @Get(':id/timeline')
  getTimeline(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestsService.getRequestTimeline(user, id);
  }

  /**
   * Single-request slip download — the printable PDF slip or the itemised CSV
   * for one request. Same server-side rendering + role-scoping as the bulk
   * /requests/export; the service re-fetches the request under the caller's
   * department scope and 404s if out of scope (IDs stay unprobeable).
   * Two-segment path, declared before `@Get(':id')` so it can't be shadowed.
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
    const out = await this.exportsService.exportSingleRequest(user, id, format);
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  // Single-request detail for the View modal. Same in-service visibility gate
  // as the timeline above; 404 (not 403) when out of scope so IDs can't be
  // probed. Declared after every static GET route so it can't shadow them.
  @Get(':id')
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestsService.getRequestDetail(user, id);
  }

  /**
   * Attach one image/video to a request the caller raised (replaces any
   * existing one). Two-segment path so `@Patch(':id')` can't shadow it.
   *
   * Throttled: every call writes a file to disk and is open to any
   * authenticated requester, so a compromised account can't fill the volume.
   */
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(10), ttl: 60_000 } })
  @Post(':id/attachment')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  @UseInterceptors(FileInterceptor('attachment', {
    storage: requestAttachmentStorage,
    fileFilter: (req, file, cb) => {
      // First cut only — both the MIME and the extension are client-supplied.
      // The real check is the magic-byte test below, once the bytes are on disk.
      const mimeOk = file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'mp4', 'mov', 'webm', 'mkv']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      else cb(new BadRequestException('Attachment must be an image or video (png/jpg/gif/webp/mp4/mov/webm).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  async uploadAttachment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @UploadedFile() attachment?: Express.Multer.File,
  ) {
    if (!attachment) throw new BadRequestException('No file received — send it as `attachment`.');

    // The declared MIME is spoofable, so verify the actual bytes and bin the
    // file if it isn't what it claims. Done before the DB row is touched, so a
    // rejected upload leaves no trace.
    const head = uploadedHead(attachment, IMAGE_VIDEO_HEAD_BYTES);
    if (!looksLikeImageOrVideo(head)) {
      await deleteStoredFile(attachment.path);
      throw new BadRequestException('That file does not look like a real image or video.');
    }

    let previousPath: string | null = null;
    try {
      ({ previousPath } = await this.requestsService.setAttachment(
        user, id, { path: attachment.path, mime: attachment.mimetype },
      ));
    } catch (e) {
      // Refused (not the owner, or no such request) — don't leave the bytes
      // behind in storage.
      await deleteStoredFile(attachment.path);
      throw e;
    }

    // Replacing an attachment orphans the old file; delete it now rather than
    // letting the store grow forever.
    if (previousPath && storedKey(previousPath) !== storedKey(attachment.path)) {
      await deleteStoredFile(previousPath);
    }
    return { ok: true, mime: attachment.mimetype };
  }

  /**
   * Stream the attachment back. Gated by the same visibility rule as the
   * request itself, so whoever can see the request can see its photo.
   */
  @Get(':id/attachment')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  async downloadAttachment(@CurrentUser() user: any, @Param('id') id: string, @Res() res: Response) {
    const row = await this.requestsService.getAttachment(user, id);
    // No res.type() here: sendStoredFile sets the type from the stored file
    // once it exists. Set up front, it also labelled a 404 "image/png", so the
    // browser could not read the "file is no longer stored" message.
    // Inline, so it still renders rather than prompting a save — but carrying
    // the name the uploader gave it, minus multer's uniqueness prefix. Without
    // this the viewer fetches a blob and any download off it lands on disk as
    // "blob" with no extension.
    const original = path.basename(row.attachmentPath!).replace(/^\d+-\d+-/, '');
    res.setHeader('Content-Disposition', `inline; filename="${original.replace(/"/g, '')}"`);
    // Same-origin in the browser, but the header is only readable to the SPA
    // when it is exposed — harmless when the proxy makes it same-origin anyway.
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    await sendStoredFile(res, row.attachmentPath!);
  }

  @Patch(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.INVENTORY)
  update(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: UpdateRequestDto) {
    return this.requestsService.updateRequest(user, id, dto);
  }

  // Creator-facing edit of a not-yet-issued request (qty / project / nature
  // / duration). Same role set as @Post (anyone who can raise a request can
  // revise their own); the service enforces owner-only + pre-issue status.
  // Two-segment path, so it can't be shadowed by the single-segment
  // `@Patch(':id')` above.
  @Patch(':id/revise')
  // Same set as POST (anyone who can raise a request can revise their own) —
  // now including PROCUREMENT/FINANCE/ASSOCIATE_FINANCE; the service enforces
  // owner-only + pre-issue status.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  revise(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: ReviseRequestDto) {
    return this.requestsService.reviseRequest(user, id, dto);
  }

  // Requester-facing withdraw of their own not-yet-issued request. Distinct
  // HTTP verb from `@Patch(':id')`, so no route collision. Same role set as
  // revise — the service enforces owner-only + pre-issue (PENDING/APPROVED).
  @Delete(':id')
  // Same set as revise — a role that can raise a request can withdraw its own
  // (service enforces owner-only + pre-issue PENDING/APPROVED).
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestsService.deleteRequest(user, id);
  }

  // Body is optional and usually empty. `qtyRequested` is present only when
  // the approver is signing off a different number from the one asked for —
  // see ApproveRequestDto.
  @Patch(':id/approve')
  // FINANCE approves as Associate Finance's manager; the service checks it.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  approve(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: ApproveRequestDto = {},
  ) {
    return this.requestsService.approveRequest(user, id, dto?.qtyRequested);
  }

  @Patch(':id/reject')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  reject(@CurrentUser() user: any, @Param('id') id: string, @Body('reason') reason?: string) {
    return this.requestsService.rejectRequest(user, id, reason);
  }

  @Patch(':id/issue')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY)
  issue(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: IssueRequestDto = {},
  ) {
    return this.requestsService.issueRequest(user, id, body?.qtyToIssue, body?.autoRaiseBackorder);
  }

  // Bulk issue — used by the BOM Batches page to atomically issue every
  // ticked line on a BOM. Any single line failure rolls the whole batch
  // back (matches the BOM submit pattern, predictable for the clerk).
  @Post('bulk-issue')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  bulkIssue(
    @CurrentUser() user: any,
    @Body() body: BulkIssueDto,
  ) {
    return this.requestsService.bulkIssueRequests(user, body?.items || []);
  }

  // Bulk initiate-return — the requester ticks several of their in-hand
  // components (often a whole BOM's worth) and returns them in one action.
  // Unlike bulk-issue this is intentionally BEST-EFFORT, not atomic: each row
  // is an independent loan, so one ineligible row (already returned, permanent,
  // not the caller's) shouldn't roll back the rest. The service loops the
  // single-item initiateReturn — same ownership check, status guard, audit log
  // and inventory fan-out — and returns a { succeeded, failed } summary.
  // Static single-segment path, declared before the `:id/*` routes (mirrors
  // bulk-issue) so it can't be swallowed as an `:id` param. Same role gate as
  // `:id/initiate-return` below; the service still enforces creator-ownership.
  @Post('bulk-initiate-return')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB)
  bulkInitiateReturn(
    @CurrentUser() user: any,
    @Body() body: BulkInitiateReturnDto,
  ) {
    return this.requestReturnService.bulkInitiateReturn(user, body?.ids || [], {
      reason: body?.reason,
      condition: body?.condition,
    });
  }

  // Bulk disposition — mark several issued items with the SAME disposition in
  // one action (e.g. a whole BOM consumed/embedded). Best-effort like
  // bulk-initiate-return: loops the single-item updateDisposition so every
  // per-row guard (ownership, IN_USE/OVERDUE status, totalDisposed bump, audit
  // log, inventory event) still fires, returning a { succeeded, failed }
  // summary. Same role gate as `:id/disposition`.
  @Post('bulk-disposition')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY, UserRole.USER, UserRole.LAB)
  bulkDisposition(
    @CurrentUser() user: any,
    @Body() body: BulkDispositionDto,
  ) {
    return this.requestsService.bulkUpdateDisposition(user, body?.ids || [], body?.disposition, body?.notes);
  }

  // User claims the previously back-ordered shortfall once stock returns.
  // Same role set as other "requester acts on their own request" routes
  // (initiate-return below) — the service then enforces creator-ownership.
  // Without an explicit @Roles, anyone authenticated could hit the endpoint;
  // the service would still 403 on ownership but defense-in-depth says
  // gate the route too.
  @Post(':id/redeem-shortfall')
  // Every role that can raise a request can act on its own back-order or ask
  // to extend its own loan; the service limits the non-approver roles to
  // requests they raised.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  redeemShortfall(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestsService.redeemShortfall(user, id);
  }

  // User declines the back-order — clears the link but leaves any pending indent untouched.
  @Post(':id/decline-shortfall')
  // Every role that can raise a request can act on its own back-order or ask
  // to extend its own loan; the service limits the non-approver roles to
  // requests they raised.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  declineShortfall(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestsService.declineShortfall(user, id);
  }

  @Post(':id/initiate-return')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB)
  initiateReturn(@CurrentUser() user: any, @Param('id') id: string, @Body() body: InitiateReturnDto) {
    return this.requestReturnService.initiateReturn(user, id, body);
  }

  /**
   * Withdraw a return that inventory hasn't confirmed yet.
   *
   * RETURN_REQUESTED previously had no reverse transition, so a mis-clicked
   * return parked the item in limbo: the overdue sweep skipped it (it only
   * looks at IN_USE) and createExtension refused it, but the borrower couldn't
   * take it back either. INVENTORY is on the role list too, for the case where
   * the borrower changes their mind at the desk; the service still restricts
   * everyone else to their own loans.
   */
  @Post(':id/cancel-return')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY, UserRole.USER, UserRole.LAB)
  cancelReturn(@CurrentUser() user: any, @Param('id') id: string, @Body() body: CancelReturnDto) {
    return this.requestReturnService.cancelReturn(user, id, body?.reason);
  }

  @Patch(':id/return')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY)
  returnReq(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: ReturnRequestDto) {
    return this.requestReturnService.returnRequest(user, id, dto);
  }

  @Patch(':id/disposition')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.INVENTORY, UserRole.USER, UserRole.LAB)
  updateDisposition(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateDispositionDto) {
    return this.requestsService.updateDisposition(user, id, body.disposition, body.notes);
  }

  // Extensions handled under requests path
  @Post(':id/extension')
  // Every role that can raise a request can act on its own back-order or ask
  // to extend its own loan; the service limits the non-approver roles to
  // requests they raised.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  createExtension(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: CreateExtensionDto) {
    return this.requestExtensionService.createExtension(user, id, dto);
  }
}

@Controller('extensions')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ExtensionsController {
  constructor(private readonly requestExtensionService: RequestExtensionService) {}

  /**
   * The approver's pending-extension queue. Same role gate as the approve
   * action below so the list and the button it powers stay in lockstep.
   * Static path declared before any param route to avoid `pending` being
   * swallowed as an `:id`.
   */
  @Get('pending')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  listPending(
    @CurrentUser() user: any,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return this.requestExtensionService.listPendingExtensions(user, {
      take: take ? Math.min(parseInt(take), 200) : undefined,
      skip: skip ? parseInt(skip) : undefined,
    });
  }

  @Patch(':id/approve')
  // FINANCE approves as Associate Finance's manager; the service checks it.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  approveExtension(@CurrentUser() user: any, @Param('id') id: string) {
    return this.requestExtensionService.approveExtension(user, id);
  }

  /**
   * Decline an extension. Same role gate and same scope/self-decision guards as
   * approve — declining is what stops the borrower re-asking, so it is as
   * consequential as granting. A reason is required.
   */
  @Patch(':id/reject')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.FINANCE)
  rejectExtension(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: RejectExtensionDto,
  ) {
    return this.requestExtensionService.rejectExtension(user, id, body.reason);
  }
}

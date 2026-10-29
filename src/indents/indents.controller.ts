import { Controller, Get, Post, Body, Patch, Delete, Param, Query, UseGuards, UseInterceptors, UploadedFile, UploadedFiles, Res, NotFoundException, BadRequestException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { limitFor } from '../common/config/throttle';
import { FileInterceptor, FileFieldsInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import * as path from 'path';
import { IndentsService } from './indents.service';
import { IndentQueryService } from './indent-query.service';
import { IndentApprovalService } from './indent-approval.service';
import { VendorAllocationService } from '../vendors';
import { ExportsService, ExportFormat, IndentDateField, SingleFormat, parseExportWho } from '../exports/exports.service';
import {
  CreateIndentDto,
  UpdateIndentStatusDto,
  UpdateRefundDto,
  ReviewIndentLinesDto,
  ApproveIndentDto,
  AddCustomsDutyDto,
  UpdateCustomsDutyDto,
  UpdateVendorOrderStatusDto,
  SaveAllocationsDto,
  SelectVendorsDto,
  SendToFinanceDto, UpdateIndentSlipDto, AssignPaymentsDto } from './dto';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole, IndentStatus, PrismaClient } from '@prisma/client';

import { looksLikeImageOrVideo, IMAGE_VIDEO_HEAD_BYTES } from '../common/utils/upload-signature.util';
import { storedFilesEngine, sendStoredFile, deleteStoredFile, storedKey, uploadedHead } from '../storage/stored-files';
import { UpdateIndentDto, UpdateVendorOrderingDto, UpdateShipmentDto, UpdateEtaDto, ReopenQuotationDto, PaymentNoteDto, PaymentNoteWithAllocationsDto, UpdateRefundStatusDto, UpdateCustomsDto } from './dto';

// Payment receipts (PDF or image) — stored under ./uploads/payment-receipts/.
// `safeUploadFilename` strips path-traversal payloads + null bytes + reserved
// names before the file ever touches the FS.
/**
 * Receipts are PDFs or images. Both the MIME type and the extension are
 * client-supplied, so neither alone is worth much — requiring both agree is
 * what closes the "exe renamed to png" gap.
 */
const receiptFileFilter = (req: any, file: Express.Multer.File, cb: any) => {
  const mimeOk = file.mimetype === 'application/pdf' || file.mimetype.startsWith('image/');
  const ext = (file.originalname.split('.').pop() || '').toLowerCase();
  const ALLOWED = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic']);
  if (mimeOk && ALLOWED.has(ext)) cb(null, true);
  // BadRequestException, not a raw Error: Nest's multer exception transform
  // passes an HttpException straight through, so the client gets a 400 with
  // this message rather than a 500 for an unacceptable upload.
  else cb(new BadRequestException('Receipt must be a PDF or image (pdf, png, jpg, jpeg, gif, webp, heic).'), false);
};

/** Flatten the two accepted field names into one list, in the order sent. */
const collectReceipts = (
  files?: { receipts?: Express.Multer.File[]; receipt?: Express.Multer.File[] },
): Express.Multer.File[] => [...(files?.receipts ?? []), ...(files?.receipt ?? [])];

// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const paymentReceiptStorage = storedFilesEngine('payment-receipts');

// Refund receipts (PDF/image) — vendor's refund confirmation email, bank
// credit screenshot, etc. Separate folder from payment receipts so the
// two concerns stay distinct in the audit + storage layer.
// Per-line indent photos. Own directory so a stray listing of the receipts
// folders never mixes procurement's money trail with requesters' photos.
// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const indentItemAttachmentStorage = storedFilesEngine('indent-items');

// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const refundReceiptStorage = storedFilesEngine('refund-receipts');

// Customs-duty receipts (bank challan / duty payment proof). Separate folder
// from payment + refund receipts so the three concerns stay distinct.
// Saved through StorageService (S3 in production) — see storage/stored-files.ts.
const customsDutyReceiptStorage = storedFilesEngine('customs-duty-receipts');

// Normalize an optional line-selection coming off a request body into a clean
// string[] (or undefined = "no selection → whole order"). The per-item
// mark-paid endpoint is multipart (FileInterceptor), so `allocationIds` can
// arrive as a JSON-array string, a CSV string, a single id, or — when the field
// is repeated — a real array; the JSON ordering endpoint sends a native array.
// One parser covers every shape so the service only ever sees string[].
function parseAllocationIds(raw: unknown): string[] | undefined {
  if (raw == null) return undefined;
  const clean = (xs: unknown[]) => xs.map((x) => String(x).trim()).filter(Boolean);
  if (Array.isArray(raw)) {
    const arr = clean(raw);
    return arr.length ? arr : undefined;
  }
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return undefined;
    if (s.startsWith('[')) {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) {
          const arr = clean(parsed);
          return arr.length ? arr : undefined;
        }
      } catch {
        /* not JSON — fall through to CSV */
      }
    }
    const arr = clean(s.split(','));
    return arr.length ? arr : undefined;
  }
  return undefined;
}

// Stream a stored receipt, but only once we know the file is actually on disk.
// A DB row can outlive its file (manual cleanup, a restore from a backup taken
// without ./uploads, a swapped volume), and `res.download` on a missing path
// raised an unhandled ENOENT that surfaced to the caller as a 500. A vanished
// file is a clean 404 — same guard the database-manager download uses. The
// callback swallows a LATE stream error (client abort, after headers) so it
// can't crash the request in these @Res() manual-mode handlers.
function sendReceiptFile(res: Response, storedPath: string, downloadName?: string): Promise<void> {
  // From S3 or disk, whichever holds it; a missing file is a 404 (stored-files).
  return sendStoredFile(res, storedPath, downloadName ?? path.basename(storedPath));
}

const INDENT_STATUS_VALUES: string[] = Object.values(IndentStatus);

// `status` / `excludeStatus` arrive as raw query strings and are handed
// straight to Prisma as `where.status`. An unrecognised member made Prisma
// throw, which surfaced as a 500 for what is plainly a bad request — so
// validate the vocabulary here and name the allowed values in a 400.
//
// Both params accept a SINGLE value or a comma-separated list (e.g.
// `status=PENDING,APPROVED`), so every element is checked independently and
// the original string is returned untouched — the service still does its own
// comma-splitting and valid values behave exactly as before.
function validateIndentStatusParam(raw: string | undefined, param: string): string | undefined {
  if (raw == null) return undefined;
  const s = String(raw).trim();
  // Empty/whitespace-only → treated as "not supplied" by the services already.
  if (!s) return undefined;
  const values = s.split(',').map((x) => x.trim()).filter(Boolean);
  const invalid = values.filter((v) => !INDENT_STATUS_VALUES.includes(v));
  if (invalid.length) {
    throw new BadRequestException(
      `Invalid \`${param}\` value${invalid.length > 1 ? 's' : ''}: ${invalid.join(', ')}. Allowed values: ${INDENT_STATUS_VALUES.join(', ')}.`,
    );
  }
  return raw;
}

// `dateField` picks the timestamp column the export window filters on. An
// unknown value produced an `undefined` column name that Prisma rejected with
// a 500; same treatment as the status params above. Mirrors the
// `IndentDateField` union in ExportsService.
const INDENT_DATE_FIELDS: IndentDateField[] = ['created', 'approved', 'paid', 'received'];

function validateIndentDateField(raw: string | undefined): IndentDateField {
  const s = (raw ?? 'created').trim() || 'created';
  if (!INDENT_DATE_FIELDS.includes(s as IndentDateField)) {
    throw new BadRequestException(
      `Invalid \`dateField\` value: ${s}. Allowed values: ${INDENT_DATE_FIELDS.join(', ')}.`,
    );
  }
  return s as IndentDateField;
}

@Controller('indents')
@UseGuards(JwtAuthGuard, RolesGuard)
export class IndentsController {
  constructor(
    private readonly indentsService: IndentsService,
    private readonly indentQueryService: IndentQueryService,
    private readonly indentApprovalService: IndentApprovalService,
    private readonly vendorAllocationService: VendorAllocationService,
    private readonly exportsService: ExportsService,
    private readonly prisma: PrismaClient,
  ) {}

  /**
   * Audit-grade export — CSV / List PDF / Detailed PDF. Server-rendered
   * so the file is tamper-evident: an auditor can trust the document
   * was produced by your infra, not post-edited in a user's browser.
   *
   * Role scoping respects buildDepartmentScope — i.e. an admin only
   * gets their administered depts, a manager only their dept, etc.
   * SUPER_ADMIN / FINANCE / PROCUREMENT / INVENTORY / LAB see all.
   *
   * Query:
   *   format     csv | list-pdf | detailed-pdf
   *   from       YYYY-MM-DD
   *   till       YYYY-MM-DD (inclusive — extended to end-of-day server-side)
   *   dateField  created | approved | paid | received
   */
  // ASSOCIATE_FINANCE is included on every READ route below: the product
  // spec gives it the same views as FINANCE, view-and-download only. It was
  // previously omitted here, so the role could list indents but got 403 on
  // every detail/receipt/export — the money records it exists to review.
  // Every WRITE route keeps its own @Roles without it.
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get('export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.ASSOCIATE_FINANCE)
  async exportIndents(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Query('format') format: ExportFormat,
    @Query('from') from: string,
    @Query('till') till: string,
    @Query('dateField') dateField: IndentDateField = 'created',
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
    const out = await this.exportsService.exportIndents(user, {
      format, from, till,
      dateField: validateIndentDateField(dateField),
      status: validateIndentStatusParam(status, 'status'),
      excludeStatus: validateIndentStatusParam(excludeStatus, 'excludeStatus'),
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      who: parseExportWho(who),
    });
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  // INVENTORY / FINANCE / ASSOCIATE_FINANCE are org-wide roles (they span all
  // departments), so they can raise indents too — same as the standard USER
  // flow. The service's department check treats them as org-wide (see
  // indents.service.ts/createInTx), so they pick any department on the form.
  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  create(@CurrentUser() user: any, @Body() createIndentDto: CreateIndentDto) {
    return this.indentsService.create(user, createIndentDto);
  }

  /**
   * Hand a batch of indents to an Associate Finance user to pay — or take them
   * back with `assigneeId: null`.
   *
   * Finance-only: deciding who pays what is Finance's call, and an AF must not
   * be able to assign work to itself. Bulk because Finance triages the whole
   * AWAITING_PAYMENT queue in one pass.
   *
   * Declared before the `:id` routes so `payments/assign` can't be captured as
   * an indent id — the same shadowing trap `dashboard/stats` is ordered around.
   */
  @Post('payments/assign')
  @Roles(UserRole.FINANCE, UserRole.SUPER_ADMIN)
  assignPayments(@CurrentUser() user: any, @Body() body: AssignPaymentsDto) {
    return this.indentsService.assignPayments(user, body.indentIds, body.assigneeId ?? null);
  }

  /** Who Finance can hand payments to — active Associate Finance users. */
  @Get('payments/assignees')
  @Roles(UserRole.FINANCE, UserRole.SUPER_ADMIN)
  paymentAssignees() {
    return this.indentsService.listPaymentAssignees();
  }

  @Get('dashboard/stats')
  // ASSOCIATE_FINANCE added: it has its own landing dashboard with three spend
  // tiles that read this endpoint, and being omitted made all three render "-"
  // while the browser console logged a 403 on every visit. Read-only figures,
  // and AF already has the same access to /indents/finance-summary.
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  getDashboardStats(@CurrentUser() user: any) {
    // Passed so an ASSOCIATE_FINANCE viewer gets its own assignments rather
    // than org-wide totals. Every other role is unaffected.
    return this.indentQueryService.getDashboardStats(user);
  }

  // Finance page summary — the 3 spend tiles (pipeline/committed/received,
  // summed across the whole scoped set) + the bounded pending-customs-duty
  // queue. Lets the Finance page render those without fetching every indent
  // into the browser; the two indent tables paginate independently via the
  // findAll endpoint below. Static path declared before any `:id` route.
  @Get('finance-summary')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  getFinanceSummary(@CurrentUser() user: any) {
    return this.indentQueryService.getFinanceSummary(user);
  }

  // Sidebar badge counts — five integers (pending / procurement queue /
  // finance payments / customs duty / refunds), scoped exactly like findAll.
  // Replaces the sidebar's old full-list pull. No @Roles: any authenticated
  // caller may ask; the per-role scope is enforced in-service so each badge
  // reflects only what that caller can see. Static path declared before any
  // `:id` route.
  @Get('badge-counts')
  getBadgeCounts(@CurrentUser() user: any) {
    return this.indentQueryService.getBadgeCounts(user);
  }

  // Claims the current user has from received indents for a given inventory
  // item. Surfaced in the component-request form so users can see "you raised
  // IND-XXX for N — buy 3 of 5". One indent item can have multiple linked
  // received events but for the MVP we summarise per-indent-item.
  @Get('my-claims')
  async myClaims(@CurrentUser() user: any, @Query('inventoryItemId') inventoryItemId?: string) {
    return this.indentQueryService.getMyClaims(user, inventoryItemId);
  }

  @Get(':id/timeline')
  getTimeline(@CurrentUser() user: any, @Param('id') id: string) {
    return this.indentQueryService.getTimeline(user, id);
  }

  // Full audit trail — merges status transitions + granular approval
  // events (admin re-approvals, CEO sign-offs, payment handoffs). Used
  // by the Finance receipt modal where the status-only timeline left
  // approval gaps that looked like missing steps.
  @Get(':id/audit')
  getAudit(@CurrentUser() user: any, @Param('id') id: string) {
    return this.indentQueryService.getAudit(user, id);
  }

  @Get()
  findAll(
    @CurrentUser() user: any,
    @Query('status') status?: IndentStatus,
    @Query('excludeStatus') excludeStatus?: string,
    @Query('departmentId') departmentId?: string,
    @Query('createdByMe') createdByMe?: string,
    @Query('teamScope') teamScope?: string,
    @Query('search') search?: string,
    @Query('includeDeleted') includeDeleted?: string,
    @Query('bomOnly') bomOnly?: string,
    @Query('regularOnly') regularOnly?: string,
    @Query('refundsOnly') refundsOnly?: string,
    @Query('paymentAssignedToMe') paymentAssignedToMe?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
    @Query('orderBy') orderBy?: string,
    @Query('view') view?: string,
  ) {
    return this.indentQueryService.findAll(user, {
      // Same raw-string-to-Prisma path as the export above (single value or a
      // comma-separated list) — a typo'd member must be a 400, not a 500.
      status: validateIndentStatusParam(status, 'status') as IndentStatus | undefined,
      excludeStatus: validateIndentStatusParam(excludeStatus, 'excludeStatus'),
      departmentId, search,
      // History views — also return soft-deleted (withdrawn) rows, marked.
      includeDeleted: includeDeleted === 'true' || includeDeleted === '1',
      // BOM lens — 'bom' shows only BOM-spawned indents, 'regular' only
      // hand-raised ones. Mutually exclusive; bomOnly wins in the service.
      bomOnly: bomOnly === 'true' || bomOnly === '1',
      regularOnly: regularOnly === 'true' || regularOnly === '1',
      // Refunds page — only indents with a tracked refund (refundStatus != NONE).
      refundsOnly: refundsOnly === 'true' || refundsOnly === '1',
      // Associate Finance's own payment queue — scoped to the caller server-side.
      paymentAssignedToMe: paymentAssignedToMe === 'true' || paymentAssignedToMe === '1',
      // Procurement's management queue passes `orderBy=priority` to float
      // emergencies to the top across pages. Anything else → default order.
      orderBy: orderBy === 'priority' ? 'priority' : undefined,
      // Approvals page (self + RP). Used by everyone for their personal
      // queue. Default dept-wide scope is intentionally avoided here —
      // a manager has no business seeing a coworker's procurement
      // detail just because they share a department.
      createdByMe: createdByMe === 'true' || createdByMe === '1',
      // Team Approvals page — manager's oversight of their direct
      // reports' indents.
      teamScope: teamScope === 'true' || teamScope === '1',
      take: take ? parseInt(take) : undefined,
      skip: skip ? parseInt(skip) : undefined,
      // `view=ledger` drops the line items, quotations and vendor orders from
      // each row — the super-admin Finances ledger reads none of them, and it
      // is the one page that pulls every indent. Any other value (or none)
      // returns the full row, so every existing caller is unchanged.
      view: view === 'ledger' ? 'ledger' : undefined,
    });
  }

  /**
   * Single-indent slip download — the printable PDF slip or the itemised CSV
   * for one indent. Same server-side rendering + role-scoping as the bulk
   * /indents/export; the service re-fetches the indent under the caller's
   * department scope and 404s if out of scope (IDs stay unprobeable).
   * Two-segment path, declared before `@Get(':id')` so it can't be shadowed.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get(':id/export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB, UserRole.USER, UserRole.ASSOCIATE_FINANCE)
  async exportOne(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Param('id') id: string,
    @Query('format') format: SingleFormat = 'pdf',
  ) {
    if (format !== 'pdf' && format !== 'csv') {
      throw new BadRequestException("format must be 'pdf' or 'csv'.");
    }
    const out = await this.exportsService.exportSingleIndent(user, id, format);
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  /**
   * All quotation versions for an indent — procurement's record of every quote
   * slip they worked on (v1, v2, …). Lightweight summaries; the printable
   * per-version slip is downloaded via the export route below. Declared before
   * `@Get(':id')` so the two-segment path isn't shadowed.
   */
  @Get(':id/quotations')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB, UserRole.USER, UserRole.ASSOCIATE_FINANCE)
  getQuotationVersions(@CurrentUser() user: any, @Param('id') id: string) {
    return this.indentQueryService.listQuotationVersions(user, id);
  }

  /**
   * Printable slip (PDF/CSV) for ONE historical quotation version — same
   * server-rendered, department-scoped pipeline as the live slip.
   */
  // Exports are the most expensive thing a caller can ask for — a detailed
  // PDF is ~16 ms of blocking CPU per row. Rate-limited per caller on top of
  // the process-wide serialisation in ExportsService.
  @Throttle({ short: { limit: limitFor(6), ttl: 60_000 }, default: { limit: limitFor(12), ttl: 60_000 } })
  @Get(':id/quotations/:quotationId/export')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB, UserRole.USER, UserRole.ASSOCIATE_FINANCE)
  async exportQuotationVersion(
    @CurrentUser() user: any,
    @Res() res: Response,
    @Param('id') id: string,
    @Param('quotationId') quotationId: string,
    @Query('format') format: SingleFormat = 'pdf',
  ) {
    if (format !== 'pdf' && format !== 'csv') {
      throw new BadRequestException("format must be 'pdf' or 'csv'.");
    }
    const out = await this.exportsService.exportIndentQuotation(user, id, quotationId, format);
    res.setHeader('Content-Type', out.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Content-Length', String(out.body.length));
    res.end(out.body);
  }

  // Single-indent fetch. Mirrors the list endpoint's `include` shape so
  // callers (eg. the procurement quote modal after a save) can hydrate
  // a single row without round-tripping the whole list. Scoping is
  // applied inside the service — global roles see all; everyone else is
  // limited to their dept + indents they created or are responsible for.
  // Same roles allowed as findAll so any user who can see the list can
  // also refresh a specific row.
  @Get(':id')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.INVENTORY, UserRole.LAB, UserRole.USER, UserRole.ASSOCIATE_FINANCE)
  findOne(@CurrentUser() user: any, @Param('id') id: string) {
    return this.indentQueryService.findOne(user, id);
  }


  /**
   * Re-submit a whole request slip — the requester's Edit on a pending indent.
   * Lines may be added, changed AND removed in one save, along with the header
   * fields they chose (project, emergency justification, accountable people).
   *
   * Two-segment path declared BEFORE `@Patch(':id')` so it can't be shadowed.
   * (Before this route existed the
   * frontend's Save was a straight 404: `:id` matches one segment, so
   * `:id/slip` fell through to nothing.)
   *
   * Same outer role set as the edit below; the service narrows it to the
   * requester's own pending indent and refuses once any quotation or vendor
   * allocation is attached to its lines.
   */
  @Patch(':id/slip')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  updateSlip(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateIndentSlipDto,
  ) {
    return this.indentsService.updateSlip(user, id, body);
  }

  @Patch(':id')
  // INVENTORY/FINANCE/ASSOCIATE_FINANCE can raise indents, so they must be able
  // to edit their OWN — assertCanModifyIndent scopes them to ownership (they
  // fall into the MANAGER/USER/LAB ownership branch), same as any requester.
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  update(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateIndentDto,
  ) {
    return this.indentsService.updateIndent(user, id, body);
  }

  @Delete(':id')
  // Same reasoning as PATCH: a role that can raise an indent can withdraw its
  // own (delete is allowed only in PENDING/APPROVED; ownership enforced in-service).
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  remove(@CurrentUser() user: any, @Param('id') id: string) {
    return this.indentsService.deleteIndent(user, id);
  }

  @Patch(':id/manager-approve')
  // FINANCE signs as Associate Finance's manager (managerCoversUser).
  @Roles(UserRole.MANAGER, UserRole.FINANCE)
  // MANAGER only, and the service additionally proves the caller actually
  // covers the requester. Admins are deliberately excluded: letting one person
  // supply both signatures would defeat a MANAGER_REQUIRED department.
  managerApprove(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ApproveIndentDto,
  ) {
    return this.indentApprovalService.managerApprove(user, id, body.decision, body.reason);
  }

  @Patch(':id/tech-approve')
  // No @Roles decorator: the service enforces "ADMIN of dept OR DepartmentLead of dept".
  // This lets specialist roles (INVENTORY/PROCUREMENT/FINANCE/etc.) tech-approve when
  // they're designated as department leads.
  techApprove(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ApproveIndentDto,
  ) {
    return this.indentApprovalService.techApprove(user, id, body.decision, body.reason, body.bypassManagerApproval);
  }

  @Patch(':id/ceo-approve')
  @Roles(UserRole.SUPER_ADMIN)
  ceoApprove(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ApproveIndentDto,
  ) {
    return this.indentApprovalService.ceoApprove(user, id, body.decision, body.reason);
  }

  // Per-line review of a spawned indent's items in its initial approval
  // window — the indent analogue of POST /bom-lists/:id/items/review,
  // surfaced inside the BOM approval slip. No @Roles decorator: the service
  // enforces SUPER_ADMIN (CEO lane) or a non-creator ADMIN of the indent's
  // department, and 400s once procurement has started quoting.
  @Post(':id/items/review')
  reviewIndentLines(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: ReviewIndentLinesDto,
  ) {
    return this.indentApprovalService.reviewLines(user, id, dto);
  }

  @Post(':id/remind')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT)
  remind(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body('type') type: 'tech' | 'ceo' | 'finance',
  ) {
    return this.indentApprovalService.sendReminder(user, id, type);
  }

  // FINANCE has read access: they need to see WHO procurement allocated
  // what to and at WHAT price before they pay. Without this the finance
  // user opens an indent in the payment queue and sees only the grand
  // total — no per-vendor breakdown to verify against vendor invoices.
  // Same scope concern as the receipt endpoints — an ADMIN was reaching
  // vendor pricing for cross-dept indents because the role guard ran
  // alone. PROCUREMENT/FINANCE are global by design; ADMIN is scoped.
  @Get(':id/allocations')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  async getAllocations(@CurrentUser() user: any, @Param('id') id: string) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    return this.vendorAllocationService.getAllocations(id);
  }

  @Post(':id/allocations')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  saveAllocations(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: SaveAllocationsDto) {
    return this.vendorAllocationService.saveAllocations(user, id, dto.allocations);
  }

  // Admin picks the final vendor(s) + qty split from the options procurement
  // quoted (the "choose 1 or 2 vendors, divide the qty" step at approval).
  // Service enforces the dept-admin / super-admin scope check.
  @Post(':id/select-vendors')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  selectVendors(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: SelectVendorsDto) {
    return this.vendorAllocationService.selectVendors(user, id, dto.selections);
  }


  // Per-vendor-order lifecycle status — the per-row "Status" column on the BOM
  // table. Advances ONE vendor order (AWAITING_PAYMENT → PAID → ORDERED →
  // IN_TRANSIT → RECEIVED, or CANCELLED) independently of the others.
  @Patch(':id/vendor-orders/:orderId/status')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE)
  updateVendorOrderStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Body() body: UpdateVendorOrderStatusDto,
  ) {
    return this.indentsService.updateVendorOrderStatus(user, id, orderId, body.status);
  }

  // Per-vendor "mark ordered" + ETA revision. Each vendor order is its own
  // website checkout placed independently, so the order date + carrier/tracking
  // notes are captured PER VENDOR (mirrors per-vendor pay + refund). From PAID
  // this transitions the order to ORDERED; from ORDERED/IN_TRANSIT it's a pure
  // ETA revision. The indent rolls up to ORDERED once every vendor is ordered.
  @Patch(':id/vendor-orders/:orderId/ordering')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE)
  updateVendorOrderOrdering(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Body() body: UpdateVendorOrderingDto,
  ) {
    return this.indentsService.updateVendorOrderOrdering(user, id, orderId, {
      ...body,
      allocationIds: parseAllocationIds(body.allocationIds),
    });
  }

  // Per-LINE shipment tracker — mark ONE line item's physical stage
  // (In transit → Customs → Reached) and optionally its own ETA, on a placed
  // order. Lines from the same vendor can ship / clear customs / arrive on
  // different days. The parent vendor order's status (and the indent rollup)
  // are derived from these per-line stages, so they can never drift apart.
  @Patch(':id/allocations/:allocId/shipment')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT)
  updateAllocationShipment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('allocId') allocId: string,
    @Body() body: UpdateShipmentDto,
  ) {
    return this.indentsService.updateAllocationShipment(user, id, allocId, body);
  }

  @Patch(':id/status')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.PROCUREMENT)
  updateStatus(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateIndentStatusDto,
  ) {
    return this.indentsService.updateStatus(user, id, dto);
  }

  // Procurement updates the expected delivery date on a live indent
  // (ORDERED or IN_TRANSIT). Vendors push their ETA around; the
  // requester sees the latest date on their dashboard so they know
  // when the items are actually expected. Separate from /status so a
  // pure ETA revision doesn't have to fake a status transition.
  @Patch(':id/eta')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT)
  updateEta(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateEtaDto,
  ) {
    return this.indentsService.updateEta(user, id, body);
  }

  // Update refund status on a cancelled paid indent (PENDING → RECEIVED /
  // DISPUTED / WRITE_OFF, etc.). Both procurement (chasing the vendor)
  // and finance (verifying money returned) can use this — whoever knows
  // the latest state updates it; the other side sees the change in the
  // audit timeline with the actor name.
  @Patch(':id/refund')
  // ASSOCIATE_FINANCE removed: setting a refund outcome (RECEIVED / WRITE_OFF /
  // DISPUTED) and attaching refund proof are money-state writes. AF is view-only
  // on payments/refunds — it keeps GET/download access via the refund-receipt
  // read endpoints. Writing refund state is FINANCE / PROCUREMENT / SUPER_ADMIN.
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE)
  updateRefund(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() dto: UpdateRefundDto,
  ) {
    return this.indentsService.updateRefund(user, id, dto);
  }

  // Procurement: hand off a READY_FOR_PAYMENT indent to Finance. Payment method
  // is chosen PER VENDOR (each vendor order = one website checkout), so the body
  // carries vendors[] = { vendorName, currency?, paymentMethod, paymentMethodNotes? }
  // with paymentMethod one of ONLINE / WIRE_TRANSFER / CHEQUE / CASH / OTHER.
  // Legacy single { paymentMethod, paymentMethodNotes } (applied to all vendors)
  // is still accepted. Materialises one VendorOrder per vendor + transitions the
  // indent to AWAITING_PAYMENT.
  @Post(':id/send-to-finance')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  sendToFinance(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: SendToFinanceDto,
  ) {
    return this.indentsService.sendToFinance(user, id, body);
  }

  // Procurement: pull a quoted indent back to QUOTATION_IN_PROGRESS to re-quote
  // when a vendor's stock ran out during the approval/payment gap. Works from
  // READY_FOR_PAYMENT and AWAITING_PAYMENT (even after handoff to Finance, as
  // long as payment hasn't been made). Hard stop at PAYMENT_DONE. Optional
  // reason is logged + surfaced to Finance when pulled out of their queue.
  @Post(':id/reopen-quotation')
  @Roles(UserRole.PROCUREMENT, UserRole.SUPER_ADMIN)
  reopenQuotation(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ReopenQuotationDto,
  ) {
    return this.indentsService.reopenQuotation(user, id, body);
  }

  // Finance: mark an AWAITING_PAYMENT indent as paid. Optional receipt upload
  // (PDF / image), required transactionId, optional notes.
  // Tight throttle on the file-upload step. Finance staff legitimately mark
  // a handful per day; an automated spray would burn disk before the global
  // limit kicks in.
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(10), ttl: 60_000 } })
  @Post(':id/mark-paid')
  // ASSOCIATE_FINANCE is allowed at the role layer and then gated per-indent
  // in the service (`assertMayPay`): it can pay only what Finance assigned to
  // it. A role check alone cannot express "…but only these rows".
  @Roles(UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  // Two field names on purpose. `receipts` is what the app sends now that a
  // payment can have several proofs; `receipt` is the single-file name every
  // older caller uses, and dropping it would break them silently for no gain.
  @UseInterceptors(FileFieldsInterceptor(
    [{ name: 'receipts', maxCount: 10 }, { name: 'receipt', maxCount: 1 }],
    {
      storage: paymentReceiptStorage,
      fileFilter: receiptFileFilter,
      // 25 MB each — handles multi-page bank-statement scans — and at most ten
      // per payment, which bounds what one request can write to disk.
      limits: { fileSize: 25 * 1024 * 1024, files: 10 },
    },
  ))
  markPaid(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: PaymentNoteDto,
    @UploadedFiles() files?: { receipts?: Express.Multer.File[]; receipt?: Express.Multer.File[] },
  ) {
    return this.indentsService.markPaid(user, id, body, collectReceipts(files));
  }

  // Finance: mark ONE vendor order as paid. Each vendor order is its own
  // website checkout, so it carries its own transactionId + receipt — one
  // payment can't span 200 vendors. The indent auto-advances to PAYMENT_DONE
  // when the last outstanding vendor order clears. Higher throttle than the
  // indent-level mark-paid since finance fires several of these per indent.
  @Throttle({ short: { limit: limitFor(30), ttl: 60_000 }, default: { limit: limitFor(30), ttl: 60_000 } })
  @Post(':id/vendor-orders/:orderId/mark-paid')
  // Same as indent-level mark-paid: role opens the door, `assertMayPay`
  // decides which indents.
  @Roles(UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  @UseInterceptors(FileInterceptor('receipt', {
    storage: paymentReceiptStorage,
    fileFilter: (req, file, cb) => {
      const mimeOk = file.mimetype === 'application/pdf' || file.mimetype.startsWith('image/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      // BadRequestException, not a raw Error: Nest's multer exception transform
      // passes an HttpException straight through, so the client gets a 400 with
      // this message. A bare Error was rewrapped as a 500 for what is simply an
      // unacceptable upload. Accepted-type rules above are unchanged.
      else cb(new BadRequestException('Receipt must be a PDF or image (pdf, png, jpg, jpeg, gif, webp, heic).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  markVendorOrderPaid(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Body() body: PaymentNoteWithAllocationsDto,
    @UploadedFile() receipt?: Express.Multer.File,
  ) {
    return this.indentsService.markVendorOrderPaid(
      user, id, orderId,
      { ...body, allocationIds: parseAllocationIds(body.allocationIds) },
      receipt?.path,
    );
  }

  /**
   * Attach one photo (or short video) to a single indent LINE.
   *
   * Creator-only, mirroring the component-request rule: the person who asked
   * for the thing is the one who can show what they mean. Everyone who can see
   * the indent can then view it — procurement above all, since they source
   * from it.
   *
   * Validation is the request endpoint's, deliberately: the declared MIME and
   * the extension are both client-supplied, so the real check is the magic-byte
   * test once the bytes are on disk. A file that fails it is deleted before any
   * database row is touched, so a rejected upload leaves nothing behind.
   */
  @Throttle({ short: { limit: limitFor(30), ttl: 60_000 }, default: { limit: limitFor(30), ttl: 60_000 } })
  @Post(':id/items/:itemId/attachment')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  @UseInterceptors(FileInterceptor('attachment', {
    storage: indentItemAttachmentStorage,
    fileFilter: (req, file, cb) => {
      const mimeOk = file.mimetype.startsWith('image/') || file.mimetype.startsWith('video/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'mp4', 'mov', 'webm', 'mkv']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      else cb(new BadRequestException('Attachment must be an image or video (png/jpg/gif/webp/mp4/mov/webm).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  async uploadIndentItemAttachment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @UploadedFile() attachment?: Express.Multer.File,
    @Body('expectName') expectName?: string,
  ) {
    if (!attachment) throw new BadRequestException('No file received — send it as `attachment`.');
    const head = uploadedHead(attachment, IMAGE_VIDEO_HEAD_BYTES);
    if (!looksLikeImageOrVideo(head)) {
      await deleteStoredFile(attachment.path);
      throw new BadRequestException('That file does not look like a real image or video.');
    }
    let previousPath: string | null = null;
    try {
      ({ previousPath } = await this.indentsService.setItemAttachment(
        user, id, itemId, { path: attachment.path, mime: attachment.mimetype }, expectName,
      ));
    } catch (e) {
      // Refused (not the raiser, or no such line) — don't leave the bytes
      // stored.
      await deleteStoredFile(attachment.path);
      throw e;
    }
    // Replacing one orphans the old file; delete it rather than letting the
    // store grow forever.
    if (previousPath && storedKey(previousPath) !== storedKey(attachment.path)) {
      await deleteStoredFile(previousPath);
    }
    return { message: 'Attached' };
  }

  /**
   * Stream one line's photo back, gated by the same visibility rule as the
   * indent itself — whoever can see the indent can see its photos.
   *
   * Never linked directly: the frontend fetches this into a blob URL, because
   * a plain <img src> would need the endpoint to be public, and these are
   * photos of a company's lab.
   */
  @Get(':id/items/:itemId/attachment')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MANAGER, UserRole.USER, UserRole.LAB, UserRole.INVENTORY, UserRole.PROCUREMENT, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE)
  async downloadIndentItemAttachment(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Res() res: Response,
  ) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const line = await this.prisma.indentItem.findFirst({
      where: { id: itemId, indentId: id },
      select: { attachmentPath: true, attachmentMime: true },
    });
    if (!line?.attachmentPath) throw new NotFoundException('No attachment on this line.');
    // No res.type() here: sendStoredFile sets the type from the stored file
    // once it exists. Set up front, it also labelled a 404 "image/png", so the
    // browser could not read the "file is no longer stored" message.
    // Inline (no download name) — it should render, not prompt a save.
    await sendStoredFile(res, line.attachmentPath);
  }

  // Stream a single vendor order's payment receipt. Same access scope as the
  // indent-level receipt download — assertCanAccessIndent gates department reach.
  @Get(':id/vendor-orders/:orderId/payment-receipt')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN, UserRole.ASSOCIATE_FINANCE)
  async downloadVendorOrderReceipt(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Res() res: Response,
  ) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const order = await this.prisma.vendorOrder.findFirst({
      where: { id: orderId, indentId: id },
      select: { paymentReceiptPath: true },
    });
    if (!order || !order.paymentReceiptPath) throw new NotFoundException('No receipt on this vendor order');
    await sendReceiptFile(res, order.paymentReceiptPath);
  }

  // Update ONE vendor order's refund (PENDING → RECEIVED / WRITE_OFF / DISPUTED,
  // etc.). Each vendor was paid in its own currency, so its refund is chased +
  // recorded in that SAME currency — the received-amount cap is the vendor's
  // order total, never a re-converted INR figure. Optional proof upload
  // (bank-credit screenshot / vendor email) rides in the same multipart call.
  // Both Procurement (chasing) and Finance (verifying) can call this.
  @Throttle({ short: { limit: limitFor(30), ttl: 60_000 }, default: { limit: limitFor(30), ttl: 60_000 } })
  @Post(':id/vendor-orders/:orderId/refund')
  // ASSOCIATE_FINANCE removed: setting a refund outcome (RECEIVED / WRITE_OFF /
  // DISPUTED) and attaching refund proof are money-state writes. AF is view-only
  // on payments/refunds — it keeps GET/download access via the refund-receipt
  // read endpoints. Writing refund state is FINANCE / PROCUREMENT / SUPER_ADMIN.
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE)
  @UseInterceptors(FileInterceptor('receipt', {
    storage: refundReceiptStorage,
    fileFilter: (req, file, cb) => {
      const mimeOk = file.mimetype === 'application/pdf' || file.mimetype.startsWith('image/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      // BadRequestException, not a raw Error: Nest's multer exception transform
      // passes an HttpException straight through, so the client gets a 400 with
      // this message. A bare Error was rewrapped as a 500 for what is simply an
      // unacceptable upload. Accepted-type rules above are unchanged.
      else cb(new BadRequestException('Receipt must be a PDF or image (pdf, png, jpg, jpeg, gif, webp, heic).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  updateVendorOrderRefund(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    // Multipart, so numerics arrive as strings — the service coerces + validates.
    @Body() body: UpdateRefundStatusDto,
    @UploadedFile() receipt?: Express.Multer.File,
  ) {
    return this.indentsService.updateVendorOrderRefund(user, id, orderId, body, receipt?.path);
  }

  // Stream a single vendor order's refund receipt. Same access scope as the
  // indent-level refund receipt download.
  @Get(':id/vendor-orders/:orderId/refund-receipt')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN)
  async downloadVendorOrderRefundReceipt(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('orderId') orderId: string,
    @Res() res: Response,
  ) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const order = await this.prisma.vendorOrder.findFirst({
      where: { id: orderId, indentId: id },
      select: { refundReceiptPath: true },
    });
    if (!order || !order.refundReceiptPath) throw new NotFoundException('No refund receipt on this vendor order');
    await sendReceiptFile(res, order.refundReceiptPath);
  }

  // Stream the payment receipt back to authenticated callers (Finance/Procurement/etc).
  // Department scope: the role guard alone let an ADMIN of dept A pull
  // receipts for indents in dept B. Same risk applies to refund receipts
  // and allocations below — assertCanAccessIndent enforces the same
  // visibility rules used by getTimeline / getAudit, so an admin can
  // only download receipts for indents they could legitimately see.
  @Get(':id/payment-receipt')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN, UserRole.ASSOCIATE_FINANCE)
  async downloadReceipt(@CurrentUser() user: any, @Param('id') id: string, @Res() res: Response) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const indent = await this.prisma.indent.findUnique({ where: { id }, select: { paymentReceiptPath: true, serialNo: true } });
    if (!indent || !indent.paymentReceiptPath) throw new NotFoundException('No receipt on this indent');
    await sendReceiptFile(res, indent.paymentReceiptPath);
  }

  /**
   * Every proof of payment on this indent.
   *
   * Metadata only — names, sizes, who uploaded and when. The files themselves
   * come one at a time from the route below, so opening a payment does not
   * stream ten PDFs nobody asked for.
   *
   * `vendorOrderId` narrows to one vendor order's payment; omitted returns the
   * indent-level ones, which are the two different things the payment screen
   * shows in two different places.
   */
  @Get(':id/payment-receipts')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN, UserRole.ASSOCIATE_FINANCE)
  async listPaymentReceipts(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Query('vendorOrderId') vendorOrderId?: string,
  ) {
    // Same reach check as every other receipt route: an admin of another
    // department, or an Associate Finance user on a payment not assigned to
    // them, must not be able to read these by guessing an indent id.
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const items = await this.prisma.paymentReceipt.findMany({
      where: { indentId: id, vendorOrderId: vendorOrderId ?? null },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true, fileName: true, fileSize: true, mimeType: true, createdAt: true,
        uploadedBy: { select: { name: true } },
      },
    });
    return { items, total: items.length };
  }

  /** One receipt's bytes. Scoped by indentId so an id from another indent 404s. */
  @Get(':id/payment-receipts/:receiptId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN, UserRole.ASSOCIATE_FINANCE)
  async downloadPaymentReceipt(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('receiptId') receiptId: string,
    @Res() res: Response,
  ) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const receipt = await this.prisma.paymentReceipt.findFirst({
      where: { id: receiptId, indentId: id },
      select: { filePath: true, fileName: true },
    });
    if (!receipt) throw new NotFoundException('Receipt not found');
    await sendReceiptFile(res, receipt.filePath, receipt.fileName);
  }

  // Refund receipt — uploaded separately from the cancel/refund PATCH
  // so it can also land LATER (e.g. vendor's email confirming refund
  // arrives a day after cancellation). Same multer config as
  // payment-receipts; just a different folder + DB column.
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(10), ttl: 60_000 } })
  @Post(':id/refund-receipt')
  // ASSOCIATE_FINANCE removed: setting a refund outcome (RECEIVED / WRITE_OFF /
  // DISPUTED) and attaching refund proof are money-state writes. AF is view-only
  // on payments/refunds — it keeps GET/download access via the refund-receipt
  // read endpoints. Writing refund state is FINANCE / PROCUREMENT / SUPER_ADMIN.
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT, UserRole.FINANCE)
  @UseInterceptors(FileInterceptor('receipt', {
    storage: refundReceiptStorage,
    fileFilter: (req, file, cb) => {
      const mimeOk = file.mimetype === 'application/pdf' || file.mimetype.startsWith('image/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      // BadRequestException, not a raw Error: Nest's multer exception transform
      // passes an HttpException straight through, so the client gets a 400 with
      // this message. A bare Error was rewrapped as a 500 for what is simply an
      // unacceptable upload. Accepted-type rules above are unchanged.
      else cb(new BadRequestException('Receipt must be a PDF or image (pdf, png, jpg, jpeg, gif, webp, heic).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 }, // 25 MB — matches payment-receipt limit
  }))
  async uploadRefundReceipt(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @UploadedFile() receipt?: Express.Multer.File,
  ) {
    if (!receipt?.path) throw new NotFoundException('No receipt file provided');
    // Only allow on indents that actually have a tracked refund (avoids
    // attaching random files to live indents). Keyed off refundStatus rather
    // than CANCELLED, so a re-ordered indent (reorderWithRefund — back in
    // procurement while its refund is chased) can still receive proof.
    const indent = await this.prisma.indent.findUnique({
      where: { id },
      select: { status: true, refundStatus: true, serialNo: true },
    });
    if (!indent) throw new NotFoundException('Indent not found');
    if (indent.refundStatus === 'NONE') {
      throw new NotFoundException('Refund receipts are only valid on indents with a tracked refund.');
    }
    // Update DB row + audit-log the upload in one transaction so the
    // audit timeline shows "Refund receipt uploaded by X" alongside
    // every other refund-related event. Without this row the file
    // appears in the DB with no story attached.
    await this.prisma.$transaction(async (tx: any) => {
      await tx.indent.update({
        where: { id },
        data: {
          refundReceiptPath: receipt.path,
          refundUpdatedById: user.id,
          refundUpdatedAt: new Date(),
        },
      });
      await tx.approvalHistory.create({
        data: {
          entityType: 'INDENT',
          entityId: id,
          action: 'REFUND_RECEIPT_UPLOADED',
          performedById: user.id,
          notes: `Refund receipt attached (${receipt.originalname})`,
        },
      });
    });
    return { ok: true, path: receipt.path };
  }

  @Get(':id/refund-receipt')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN)
  async downloadRefundReceipt(@CurrentUser() user: any, @Param('id') id: string, @Res() res: Response) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const indent = await this.prisma.indent.findUnique({ where: { id }, select: { refundReceiptPath: true, serialNo: true } });
    if (!indent || !indent.refundReceiptPath) throw new NotFoundException('No refund receipt on this indent');
    await sendReceiptFile(res, indent.refundReceiptPath);
  }

  // ---- Customs clearance (any indent in transit; currency-agnostic) ------
  // Procurement records customs detail (documentation, CHA delivery-order slip,
  // duty shipment fields). No status change — the indent stays IN_TRANSIT;
  // users only ever see a "Customs clearance" label.
  @Patch(':id/customs')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT)
  updateCustoms(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: UpdateCustomsDto,
  ) {
    return this.indentsService.updateCustoms(user, id, body);
  }

  // Procurement raises a customs-duty payment (INTERNAL local charges /
  // INTERNATIONAL foreign duty) for Finance to settle.
  @Post(':id/customs-duty')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT)
  addCustomsDuty(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: AddCustomsDutyDto,
  ) {
    return this.indentsService.addCustomsDuty(user, id, body);
  }

  // Procurement edits a PENDING customs-duty row (amount/currency) before
  // Finance settles it. Locked once PAID (enforced in the service).
  @Patch(':id/customs-duty/:payId')
  @Roles(UserRole.SUPER_ADMIN, UserRole.PROCUREMENT)
  updateCustomsDuty(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('payId') payId: string,
    @Body() body: UpdateCustomsDutyDto,
  ) {
    return this.indentsService.updateCustomsDuty(user, id, payId, body);
  }

  // Finance marks a customs-duty row paid (txn id required + optional receipt).
  // Same multer config + throttle as mark-paid; the indent status is untouched.
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(10), ttl: 60_000 } })
  @Post(':id/customs-duty/:payId/pay')
  // ASSOCIATE_FINANCE removed: paying a customs-duty row is a mark-paid-class
  // action (records a transaction id + receipt against real money out). AF is
  // view-only on payments (the /customs-duty/:payId/receipt GET below keeps AF
  // read access); marking one paid is FINANCE / SUPER_ADMIN only, consistent
  // with mark-paid and the "AF = FINANCE minus mark-paid" role doctrine.
  @Roles(UserRole.FINANCE, UserRole.SUPER_ADMIN)
  @UseInterceptors(FileInterceptor('receipt', {
    storage: customsDutyReceiptStorage,
    fileFilter: (req, file, cb) => {
      const mimeOk = file.mimetype === 'application/pdf' || file.mimetype.startsWith('image/');
      const ext = (file.originalname.split('.').pop() || '').toLowerCase();
      const ALLOWED = new Set(['pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic']);
      if (mimeOk && ALLOWED.has(ext)) cb(null, true);
      // BadRequestException, not a raw Error: Nest's multer exception transform
      // passes an HttpException straight through, so the client gets a 400 with
      // this message. A bare Error was rewrapped as a 500 for what is simply an
      // unacceptable upload. Accepted-type rules above are unchanged.
      else cb(new BadRequestException('Receipt must be a PDF or image (pdf, png, jpg, jpeg, gif, webp, heic).'), false);
    },
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  }))
  payCustomsDuty(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Param('payId') payId: string,
    @Body() body: PaymentNoteDto,
    @UploadedFile() receipt?: Express.Multer.File,
  ) {
    return this.indentsService.payCustomsDuty(user, id, payId, body, receipt?.path);
  }

  // Stream a customs-duty receipt to authorised callers (same scope as the
  // payment/refund receipt endpoints).
  @Get(':id/customs-duty/:payId/receipt')
  @Roles(UserRole.SUPER_ADMIN, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.PROCUREMENT, UserRole.ADMIN)
  async downloadCustomsDutyReceipt(@CurrentUser() user: any, @Param('id') id: string, @Param('payId') payId: string, @Res() res: Response) {
    await this.indentQueryService.assertCanAccessIndent(user, id);
    const payment = await this.prisma.customsDutyPayment.findUnique({ where: { id: payId }, select: { indentId: true, receiptPath: true } });
    if (!payment || payment.indentId !== id || !payment.receiptPath) throw new NotFoundException('No receipt on this customs duty payment');
    await sendReceiptFile(res, payment.receiptPath);
  }
}

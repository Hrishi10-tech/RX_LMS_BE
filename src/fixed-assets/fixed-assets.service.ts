import { mimeForPath } from '../storage/stored-files';
import { appUrl as appBaseUrl } from '../common/config/app-url';
import { Injectable, NotFoundException, ForbiddenException, BadRequestException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { ASSIGNABLE_USER } from '../common/utils/assignable-user.util';
import { PrismaClient, AssetCategory, AssetCondition, FixedAssetType, AssetOwnership, UserRole, FixedAssetEventType, Prisma } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { generateSerial } from '../common/utils/serial-generator.util';
import { buildDepartmentScope, getAdminDepartmentIds, narrowDepartmentFilter } from '../common/utils/department-scope.util';
import { startOfDayIST } from '../common/utils/ist-day.util';
import { escapeCsvRow } from '../common/utils/csv-escape.util';
import { assetEditRefusal, purchaseValueChanges } from './fixed-asset-edit-guard.util';
import { looksLikeImageOrVideo, IMAGE_VIDEO_HEAD_BYTES } from '../common/utils/upload-signature.util';
import { StorageService } from '../storage';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationType } from '@prisma/client';
import { FixedAssetCustomFieldsService } from './fixed-asset-custom-fields.service';
import { DepreciationService } from '../depreciation/depreciation.service';
import { DepreciationMethod } from '@prisma/client';

// MIME types we accept for asset photos. Limiting to images keeps the
// gallery viewer simple — documents, PDFs etc. would need a different UI.
const ALLOWED_PHOTO_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
]);
const MAX_PHOTO_BYTES = 10 * 1024 * 1024; // 10MB — generous for a phone photo, capped so multer + memory don't blow up.

// Video formats. Limited to the three the HTML5 <video> tag plays
// natively in modern browsers (mp4/H.264, webm/VP9, quicktime/H.264).
// 100 MB cap is roomy for a 30s walk-around clip on a phone but stops
// pathological multi-minute 4K uploads from filling the disk.
const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
]);
const MAX_VIDEO_BYTES = 100 * 1024 * 1024; // 100MB

@Injectable()
export class FixedAssetsService {
  private readonly logger = new Logger(FixedAssetsService.name);
  constructor(
    private prisma: PrismaClient,
    private storage: StorageService,
    private notifications: NotificationsService,
    private customFields: FixedAssetCustomFieldsService,
    // Depreciation engine — used here to auto-fill per-category defaults
    // (useful-life / method / salvage) at asset creation time so Finance
    // doesn't have to type them per asset.
    private depreciation: DepreciationService,
  ) {}

  /**
   * Resolve an asset's location to the canonical AssetLocation FK + a
   * denormalized name snapshot. `locationId` is the source of truth; the
   * `location` string is kept in sync so legacy readers + the CSV export
   * keep working without a join. Callers may pass either:
   *   - locationId  → look it up, snapshot its current name.
   *   - location    → match an existing lab by name (case-insensitive);
   *                   if none matches we keep the free-text string with a
   *                   null FK (covers ad-hoc labels not yet promoted to labs).
   * Returns the pair to write. Throws if a supplied locationId is unknown.
   */
  /**
   * Refuse a read of an asset outside the caller's department scope.
   *
   * `GET /fixed-assets` is department-scoped, but every DETAIL route
   * (`:id`, `:id/photos`, `:id/videos`, `:id/history`, `:id/maintenance`,
   * `:id/qr.png`) took no caller at all and did a bare lookup by id — so a
   * department-scoped ADMIN who had an asset id could read a foreign
   * department's asset, its photos, its history and its QR code, none of which
   * their own list would ever show them.
   *
   * Throws 404, not 403: a 403 confirms the id exists, which turns these routes
   * into an id oracle. Out of scope should be indistinguishable from absent.
   *
   * Only ADMIN is scoped — getAdminDepartmentIds returns null for every other
   * role, and SUPER_ADMIN / INVENTORY / FINANCE / ASSOCIATE_FINANCE / PROCUREMENT
   * are org-wide on the asset register by design (see READ_ROLES).
   */
  private async assertAssetVisible(currentUser: AuthenticatedUser | undefined, assetId: string) {
    if (!currentUser) return;
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (!adminDepts) return;
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: { departmentId: true },
    });
    if (!asset || !adminDepts.includes(asset.departmentId)) {
      throw new NotFoundException('Asset not found');
    }
  }

  private async resolveLocation(input: { locationId?: string | null; location?: string | null }): Promise<{ locationId: string | null; location: string }> {
    if (input.locationId) {
      const lab = await this.prisma.assetLocation.findUnique({ where: { id: input.locationId }, select: { id: true, name: true } });
      if (!lab) throw new NotFoundException('Location not found');
      return { locationId: lab.id, location: lab.name };
    }
    const name = (input.location ?? '').trim();
    if (!name) return { locationId: null, location: '' };
    const match = await this.prisma.assetLocation.findFirst({
      where: { name: { equals: name, mode: 'insensitive' } },
      select: { id: true, name: true },
    });
    return match ? { locationId: match.id, location: match.name } : { locationId: null, location: name };
  }

  // POST/PATCH /fixed-assets accept a loose body (no whitelist DTO — a strict
  // one risks 400-ing the asset form if any field the UI sends is unlisted).
  // This validates the dangerous fields explicitly so a bad enum or a NaN /
  // out-of-range money value can't reach the DB (Prisma would 500, or persist
  // NaN). Only checks fields that are actually present, so partial updates and
  // sparse intangible records still work.
  private static readonly ASSET_MONEY_CAP = 1_000_000_000_000; // mirrors AMOUNT_CAP elsewhere
  private validateAssetFields(data: any) {
    const enumChecks: Array<[string, any]> = [
      ['category', AssetCategory],
      ['condition', AssetCondition],
      ['assetType', FixedAssetType],
      ['ownership', AssetOwnership],
      ['depreciationMethod', DepreciationMethod],
    ];
    for (const [field, enumObj] of enumChecks) {
      const v = data[field];
      if (v !== undefined && v !== null && !Object.values(enumObj).includes(v)) {
        throw new BadRequestException(`Invalid ${field}: "${v}". Allowed: ${Object.values(enumObj).join(', ')}.`);
      }
    }
    const moneyFields = ['purchaseValue', 'currentValue', 'salvageValue'];
    for (const field of moneyFields) {
      const v = data[field];
      if (v !== undefined && v !== null) {
        const n = Number(v);
        if (!Number.isFinite(n)) throw new BadRequestException(`${field} must be a number.`);
        if (n < 0) throw new BadRequestException(`${field} cannot be negative.`);
        if (n > FixedAssetsService.ASSET_MONEY_CAP) throw new BadRequestException(`${field} is unrealistically large.`);
      }
    }
    const intFields = ['maintenanceIntervalDays', 'usefulLifeMonths'];
    for (const field of intFields) {
      const v = data[field];
      if (v !== undefined && v !== null) {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) throw new BadRequestException(`${field} must be a non-negative whole number.`);
      }
    }
  }

  /**
   * Referenced rows must EXIST before the write.
   *
   * validateAssetFields above guards enums and money, but nothing checked that
   * a department / company / custodian / location id actually resolves. Prisma
   * then rejected the nested connect and the caller got a bare 500 "Internal
   * server error" — for a missing departmentId, for an id that simply does not
   * exist, and on the update path for a move to a department that is not there.
   * A 500 tells the user nothing and reads as a broken app rather than a bad
   * value they can correct.
   *
   * `requireDepartment` is set on create, where the column is mandatory; an
   * update only checks the ids it was actually given, so partial updates and
   * sparse intangible records keep working.
   */
  /**
   * What a COMPLETE asset looks like — the single source of truth, shared with
   * the approvals gate.
   *
   * These two paths had drifted badly: a proposal was refused until fourteen
   * fields were filled in, while the direct create accepted four. So the
   * REVIEWED route demanded more than the unreviewed one, which is backwards —
   * Finance could enter a half-filled asset that an Associate would have been
   * refused for. Both now run this list, so neither can quietly relax.
   *
   * Kept static and label-returning (rather than throwing) so the approvals
   * service can use the same answer for its DRAFT/PENDING distinction: a draft
   * is allowed to be incomplete, submitting for review is not.
   */
  static readonly CREATE_REQUIRED: Array<{ key: string; label: string }> = [
    // Mandatory in the schema — NOT NULL with no default, so an asset cannot
    // physically exist without them.
    { key: 'name',          label: 'name' },
    { key: 'category',      label: 'category' },
    { key: 'departmentId',  label: 'department' },
    // Purchase value and date are NOT here, by the owner's decision
    // (22 Oct 2026): an asset can be recorded before anyone has the invoice.
    // Without them it is not depreciated and appears in no depreciation total
    // until they are filled in — the register flags such assets so they can be
    // found (see needsDepreciationData in the frontend).
  ];

  /*
   * Deliberately NOT required, and why — this list was thirteen fields plus
   * location and custodian, and nobody could say which of them mattered:
   *
   *   condition, assetType, ownership   the schema already defaults these
   *                                     (WORKING / TANGIBLE / OWNED), so
   *                                     demanding a choice adds a step and
   *                                     changes nothing.
   *   usefulLifeMonths                  backfilled from the category
   *                                     depreciation default — asking someone
   *                                     to type a number the system already
   *                                     knows invites a wrong one.
   *   currentValue                      derived from purchase value and
   *                                     depreciation; it is an output.
   *   company, warranty, next
   *   maintenance, service interval,    genuinely useful, genuinely optional.
   *   location, custodian               A warranty date nobody has yet is not
   *                                     a reason to refuse to record an asset.
   *
   * The bar is: could Finance close the books with this row? Everything else
   * is detail that can be filled in later by whoever knows it.
   */

  /** First missing field's label, or null when the payload is complete. */
  static firstMissingCreateField(changes: any): string | null {
    for (const f of FixedAssetsService.CREATE_REQUIRED) {
      const v = changes?.[f.key];
      // A name of "   " is a missing name. The direct-create path used to trim
      // before checking and the proposal path did not, so the same payload was
      // accepted by one and rejected by the other.
      if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return f.label;
    }
    return null;
  }

  /**
   * Public wrapper so the approvals service can run the SAME field checks at
   * submission time. Without it the two paths validated differently: a
   * proposal could carry an invalid enum all the way to the reviewer, who then
   * saw an error about a value somebody else had typed.
   */
  validateProposedAssetFields(data: any) {
    this.validateAssetFields(data);
  }

  private async validateAssetReferences(data: any, opts: { requireDepartment: boolean }) {
    if (opts.requireDepartment && !data.departmentId) {
      throw new BadRequestException('departmentId is required — an asset must belong to a department.');
    }
    const checks: Array<[string, string, (id: string) => Promise<unknown>]> = [
      ['departmentId', 'Department', (id) => this.prisma.department.findUnique({ where: { id }, select: { id: true } })],
      ['companyId',    'Company',    (id) => this.prisma.company.findUnique({ where: { id }, select: { id: true } })],
      ['custodianId',  'Custodian',  (id) => this.prisma.user.findFirst({ where: { id, deletedAt: null }, select: { id: true } })],
      ['locationId',   'Location',   (id) => this.prisma.assetLocation.findUnique({ where: { id }, select: { id: true } })],
    ];
    for (const [field, label, lookup] of checks) {
      const id = data[field];
      if (id === undefined || id === null || id === '') continue;
      const found = await lookup(id);
      if (!found) throw new BadRequestException(`${label} not found for ${field}: "${id}".`);
    }
  }

  async create(currentUser: AuthenticatedUser, data: {
    name: string;
    category: AssetCategory;
    departmentId: string;
    location?: string;
    locationId?: string;
    custodianId?: string;
    // Free-form custodian label — used when the custodian isn't a user
    // (e.g. "Common / General", "Reception"). Exclusive with custodianId
    // at the UX level; the schema allows either independently.
    custodianLabel?: string | null;
    condition?: AssetCondition;
    description?: string;
    remarks?: string;
    warrantyExpiresAt?: string | null;
    nextMaintenanceDueAt?: string | null;
    maintenanceIntervalDays?: number | null;
    customValues?: Record<string, string>;
    // Finance-side fields (added in the company / value-tracking phase).
    // All optional so older callers + sparse intangible records still work.
    assetType?: 'TANGIBLE' | 'INTANGIBLE';
    companyId?: string | null;
    ownership?: 'OWNED' | 'SHARED';
    purchaseValue?: number | null;
    currentValue?: number | null;
    purchaseDate?: string | null;
    // Depreciation overrides — Finance can set these per-asset, or leave
    // them blank to inherit from CategoryDepreciationDefault. Setting
    // `depreciationMethod: 'NONE'` opts the asset out entirely (e.g. land,
    // already fully depreciated, intangibles Finance wants to track at cost).
    usefulLifeMonths?: number | null;
    salvageValue?: number | null;
    depreciationMethod?: DepreciationMethod | null;
    depreciationStartDate?: string | null;
  }) {
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(data.departmentId)) {
      throw new ForbiddenException('Cannot create assets outside your departments');
    }

    this.validateAssetFields(data);
    // Both creation paths now gate on the SAME list. They used not to: the
    // reviewed route (submit-for-approval) enforced CREATE_REQUIRED while the
    // direct route enforced only what the schema physically demands, so the
    // way to put an unusable asset on the register was to have the privilege
    // to skip review — backwards.
    //
    // The old objection to unifying them was sound against the old list, which
    // ran to thirteen fields including warranty expiry, service interval and a
    // company: an intangible asset such as a software licence has no warranty
    // or service schedule, and a fresh install with no companies on file could
    // not create an asset at all. That list has since been cut to five, all of
    // which either cannot be NULL in the schema or are what depreciation is
    // computed from. An asset missing purchase value or date sits on the
    // register and contributes nothing to any financial total — the one kind of
    // incompleteness that actually costs money — so there is no longer a case
    // for letting the unreviewed path wave it through.
    const missing = FixedAssetsService.firstMissingCreateField(data);
    if (missing) {
      throw new BadRequestException(`Asset ${missing} is required.`);
    }
    await this.validateAssetReferences(data, { requireDepartment: true });
    if (!data.category || !Object.values(AssetCategory).includes(data.category)) {
      throw new BadRequestException('A valid asset category is required.');
    }

    // Pull category defaults so Finance only has to override the rare exception.
    // If the caller already supplied any of useful-life / method / salvage,
    // their value wins (the spread order below ensures explicit wins over default).
    const purchaseDate = data.purchaseDate ? new Date(data.purchaseDate) : null;
    const categoryDefaults = await this.depreciation.getDefaultsPayloadForCategory(
      data.category,
      data.purchaseValue ?? null,
      purchaseDate,
    );

    const resolvedLoc = await this.resolveLocation(data);

    return this.prisma.$transaction(async (tx) => {
      const assetTag = await generateSerial(tx, 'fixedAsset', 'FA');
      const created = await tx.fixedAsset.create({
        data: {
          assetTag,
          name: data.name,
          description: data.description,
          category: data.category,
          departmentId: data.departmentId,
          location: resolvedLoc.location,
          locationId: resolvedLoc.locationId,
          custodianId: data.custodianId || null,
          custodianLabel: data.custodianLabel?.trim() || null,
          condition: data.condition || 'WORKING',
          remarks: data.remarks,
          pictures: [],
          videos: [],
          warrantyExpiresAt: data.warrantyExpiresAt ? new Date(data.warrantyExpiresAt) : null,
          nextMaintenanceDueAt: data.nextMaintenanceDueAt ? new Date(data.nextMaintenanceDueAt) : null,
          maintenanceIntervalDays: data.maintenanceIntervalDays ?? null,
          // Finance fields — fall back to schema defaults when unset.
          assetType: data.assetType ?? 'TANGIBLE',
          companyId: data.companyId || null,
          ownership: data.ownership ?? 'OWNED',
          purchaseValue: data.purchaseValue != null ? data.purchaseValue : null,
          // currentValue defaults to purchaseValue at creation — the
          // monthly cron decrements it from there. (Finance can override
          // for legacy assets that are already partly depreciated.)
          currentValue: data.currentValue != null
            ? data.currentValue
            : (data.purchaseValue != null ? data.purchaseValue : null),
          purchaseDate,
          // Depreciation: category defaults first, then per-asset overrides
          // win. If the caller explicitly passed null, that's still null
          // (intentional opt-out signal) — only `undefined` triggers the
          // default. This is why we check === null vs == null carefully.
          ...categoryDefaults,
          ...(data.usefulLifeMonths !== undefined && { usefulLifeMonths: data.usefulLifeMonths ?? null }),
          ...(data.salvageValue !== undefined && { salvageValue: data.salvageValue }),
          ...(data.depreciationMethod !== undefined && { depreciationMethod: data.depreciationMethod }),
          ...(data.depreciationStartDate !== undefined && {
            depreciationStartDate: data.depreciationStartDate ? new Date(data.depreciationStartDate) : null,
          }),
        },
        include: {
          department: true,
          custodian: { select: { id: true, name: true, email: true } },
          company: { select: { id: true, name: true, isOwn: true } },
          locationRef: { select: { id: true, name: true } },
        },
      });

      // Step 6: write initial custom-field values within the same tx so
      // they're created atomically with the asset.
      if (data.customValues && typeof data.customValues === 'object') {
        await this.customFields.setValues(created.id, data.customValues);
      }
      // Audit: kick off the event timeline with the initial state. Stored
      // as a flat snapshot (no `from` half) so the history view can render
      // "Asset created with these fields" cleanly.
      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: created.id,
          eventType: FixedAssetEventType.CREATED,
          performedById: currentUser.id,
          diff: {
            name: data.name,
            category: data.category,
            assetType: data.assetType ?? 'TANGIBLE',
            departmentId: data.departmentId,
            companyId: data.companyId || null,
            ownership: data.ownership ?? 'OWNED',
            location: resolvedLoc.location,
            custodianId: data.custodianId || null,
            condition: data.condition || 'WORKING',
            purchaseValue: data.purchaseValue ?? null,
            currentValue: data.currentValue ?? null,
            purchaseDate: data.purchaseDate ?? null,
          },
          notes: `Asset tagged ${assetTag}`,
        },
      });
      return created;
    });
  }

  async findAll(currentUser: AuthenticatedUser, filters: {
    category?: AssetCategory;
    condition?: AssetCondition;
    location?: string;
    locationId?: string;
    departmentId?: string;
    search?: string;
    take?: number;
    skip?: number;
  },
    opts?: { maxTake?: number },
  ) {
    const where: any = {
      ...buildDepartmentScope(currentUser, {
        globalRoles: [UserRole.INVENTORY],
      }),
    };

    if (filters.category) where.category = filters.category;
    if (filters.condition) where.condition = filters.condition;
    narrowDepartmentFilter(where, filters.departmentId);
    // Prefer the exact-FK filter (reliable now that labs are first-class);
    // fall back to the legacy free-text contains for ad-hoc string labels.
    if (filters.locationId) where.locationId = filters.locationId;
    else if (filters.location) where.location = { contains: filters.location, mode: 'insensitive' };
    // Name OR asset tag. The search box says "Search by name or asset tag" and
    // this matched the name alone, so looking an asset up by the number
    // printed on its own sticker — which is how anyone standing in front of
    // the thing would do it — returned "No fixed assets tracked yet". An empty
    // register and a search that does not search read identically, and the
    // first one is the wrong conclusion to hand someone holding the asset.
    if (filters.search) {
      where.OR = [
        { name: { contains: filters.search, mode: 'insensitive' } },
        { assetTag: { contains: filters.search, mode: 'insensitive' } },
        // Who holds it, and custom fields such as the serial number — both on
        // screen, neither searchable before.
        { custodian: { name: { contains: filters.search, mode: 'insensitive' } } },
        { custodianLabel: { contains: filters.search, mode: 'insensitive' } },
        { customValues: { some: { value: { contains: filters.search, mode: 'insensitive' } } } },
      ];
    }

    // 500 is the right ceiling for the paginated table, but exportCsv asks for
    // 10,000 and was being clamped to 500 — so an export of a register with
    // more than 500 assets silently produced a 500-row file. The ceiling is a
    // separate ARGUMENT rather than a field on `filters`, because `filters`
    // originates from query parameters and a caller must not be able to raise
    // its own limit.
    const take = Math.min(filters.take || 200, opts?.maxTake ?? 500);
    const skip = filters.skip || 0;

    const [items, total] = await Promise.all([
      this.prisma.fixedAsset.findMany({
        where,
        // `select` (not `include`) so the per-cron reminder bookkeeping
        // scalars + `updatedAt` never ship to the asset list — no consumer
        // reads them. Every field the list/edit/depreciation UIs touch is
        // kept; only the 6 proven-unread columns below are omitted.
        select: {
          id: true,
          assetTag: true,
          name: true,
          description: true,
          category: true,
          assetType: true,
          departmentId: true,
          companyId: true,
          ownership: true,
          location: true,
          locationId: true,
          custodianId: true,
          custodianLabel: true,
          condition: true,
          pictures: true,
          videos: true,
          remarks: true,
          purchaseValue: true,
          currentValue: true,
          purchaseDate: true,
          usefulLifeMonths: true,
          salvageValue: true,
          depreciationMethod: true,
          depreciationStartDate: true,
          warrantyExpiresAt: true,
          nextMaintenanceDueAt: true,
          maintenanceIntervalDays: true,
          createdAt: true,
          department: { select: { id: true, name: true } },
          custodian: { select: { id: true, name: true, email: true } },
          // Company surfaces on the main asset list so finance can scan
          // "which company holds it" without opening each row. `code` dropped
          // — list shows name + (partner) flag only.
          company: { select: { id: true, name: true, isOwn: true } },
          locationRef: { select: { id: true, name: true } },
          // Omitted (cron-only / unread by any client):
          // notifiedMaintenance14DaysBefore, notifiedMaintenance7DaysBefore,
          // lastMaintenanceDayNotifiedAt, notifiedWarranty30DaysBefore,
          // notifiedWarranty7DaysBefore, updatedAt.
        },
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.fixedAsset.count({ where }),
    ]);

    return { items, total };
  }

  async findOne(id: string, currentUser?: AuthenticatedUser) {
    await this.assertAssetVisible(currentUser, id);
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id },
      include: {
        department: true,
        custodian: { select: { id: true, name: true, email: true } },
        company: { select: { id: true, name: true, code: true, isOwn: true } },
        locationRef: { select: { id: true, name: true } },
        // Step 6: include custom field values so the asset detail view can
        // render the dynamic form without a separate fetch.
        customValues: { include: { field: true } },
      },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    return asset;
  }

  /**
   * `opts.reviewerRole` is set when an approved proposal is being applied:
   * the apply runs as the proposer (for attribution and scope), but it is the
   * reviewer's approval that authorises a change to the money fields.
   */
  async update(currentUser: AuthenticatedUser, id: string, data: any, opts?: { reviewerRole?: UserRole }) {
    const asset = await this.prisma.fixedAsset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Asset not found');

    // Disposal and the books' money fields are not plain edits — see the util
    // for why. Posted periods are only counted when the cost actually moves.
    const postedPeriods = purchaseValueChanges(asset.purchaseValue, data.purchaseValue)
      ? await this.prisma.depreciationEntry.count({ where: { assetId: id } })
      : 0;
    const refusal = assetEditRefusal({
      roles: [currentUser.role, ...(opts?.reviewerRole ? [opts.reviewerRole] : [])],
      current: { condition: asset.condition, purchaseValue: asset.purchaseValue, currentValue: asset.currentValue },
      next: { condition: data.condition, purchaseValue: data.purchaseValue, currentValue: data.currentValue },
      postedPeriods,
    });
    if (refusal) {
      // Role-shaped refusals are a 403; the rest are a 400 about the data.
      if (refusal.startsWith('Only Finance')) throw new ForbiddenException(refusal);
      throw new BadRequestException(refusal);
    }

    this.validateAssetFields(data);
    await this.validateAssetReferences(data, { requireDepartment: false });

    // Department scope — mirror create/transfer/maintenance. Without this a
    // dept-scoped ADMIN could PATCH any asset org-wide (rewrite value, condition,
    // or move it between departments). Block editing an asset outside the
    // caller's departments, and block re-homing it into a department they don't
    // administer. SUPER_ADMIN/FINANCE (adminDepts === null) are unrestricted.
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot edit assets outside your departments');
    }
    if (
      adminDepts &&
      data.departmentId !== undefined &&
      data.departmentId !== asset.departmentId &&
      !adminDepts.includes(data.departmentId)
    ) {
      throw new ForbiddenException('Cannot move an asset into a department you do not administer');
    }

    const updateData: any = {};
    if (data.name !== undefined) updateData.name = data.name;
    if (data.description !== undefined) updateData.description = data.description;
    if (data.category !== undefined) updateData.category = data.category;
    if (data.departmentId !== undefined) updateData.departmentId = data.departmentId;
    // Location: accept either the FK (locationId) or a name string and resolve
    // to the canonical pair so the denormalized `location` name stays in sync
    // with `locationId`. Only touch these when the caller actually sent one.
    if (data.locationId !== undefined || data.location !== undefined) {
      const resolvedLoc = await this.resolveLocation(data);
      updateData.location = resolvedLoc.location;
      updateData.locationId = resolvedLoc.locationId;
    }
    if (data.custodianId !== undefined) updateData.custodianId = data.custodianId || null;
    if (data.custodianLabel !== undefined) updateData.custodianLabel = data.custodianLabel?.trim?.() || null;
    if (data.condition !== undefined) updateData.condition = data.condition;
    if (data.remarks !== undefined) updateData.remarks = data.remarks;
    // Cleanup-on-replacement — when the picture/video array is rewritten
    // (asset edit form), any keys present before but missing after are
    // orphans. Compute the diff now; actually delete the storage objects
    // AFTER the DB update succeeds (so a failed update doesn't wipe
    // files we'd otherwise still reference).
    const removedPictureKeys: string[] = [];
    const removedVideoKeys: string[] = [];
    // The edit form may only REORDER or REMOVE what this asset already has.
    // New photos and videos arrive through the upload routes, which mint the
    // key themselves. Taking any string here let a user put another file's key
    // — a payment receipt read from an indent — on an asset, open it through
    // the asset's photo links, then remove it again, which deleted the receipt
    // from storage.
    const foreign = (next: unknown, current: string[] | null | undefined) =>
      (Array.isArray(next) ? next : []).filter((k) => !(current ?? []).includes(k));
    if (foreign(data.pictures, asset.pictures).length > 0 || foreign(data.videos, asset.videos).length > 0) {
      throw new BadRequestException('Photos and videos are added with the upload button, not by editing the list.');
    }
    if (data.pictures !== undefined) {
      updateData.pictures = data.pictures;
      const before = asset.pictures || [];
      const after = data.pictures || [];
      for (const k of before) if (!after.includes(k)) removedPictureKeys.push(k);
    }
    if (data.videos !== undefined) {
      updateData.videos = data.videos;
      const before = asset.videos || [];
      const after = data.videos || [];
      for (const k of before) if (!after.includes(k)) removedVideoKeys.push(k);
    }
    // Step 8: maintenance/warranty fields. ISO strings come in from the
    // frontend datepicker; Prisma coerces to DateTime. Pass null to clear.
    // Touching either date resets the per-cycle reminder flags so the
    // cron sees the new window fresh (otherwise pushing the date forward
    // could leave `notified7DaysBefore=true` stale and skip the new mark).
    if (data.warrantyExpiresAt !== undefined) {
      updateData.warrantyExpiresAt = data.warrantyExpiresAt ? new Date(data.warrantyExpiresAt) : null;
      updateData.notifiedWarranty30DaysBefore = false;
      updateData.notifiedWarranty7DaysBefore = false;
    }
    if (data.nextMaintenanceDueAt !== undefined) {
      updateData.nextMaintenanceDueAt = data.nextMaintenanceDueAt ? new Date(data.nextMaintenanceDueAt) : null;
      updateData.notifiedMaintenance14DaysBefore = false;
      updateData.notifiedMaintenance7DaysBefore = false;
      updateData.lastMaintenanceDayNotifiedAt = null;
    }
    if (data.maintenanceIntervalDays !== undefined) updateData.maintenanceIntervalDays = data.maintenanceIntervalDays === null ? null : Number(data.maintenanceIntervalDays);
    // Finance-side fields.
    if (data.assetType !== undefined) updateData.assetType = data.assetType;
    if (data.companyId !== undefined) updateData.companyId = data.companyId || null;
    if (data.ownership !== undefined) updateData.ownership = data.ownership;
    if (data.purchaseValue !== undefined) updateData.purchaseValue = data.purchaseValue === null ? null : Number(data.purchaseValue);
    if (data.currentValue !== undefined) updateData.currentValue = data.currentValue === null ? null : Number(data.currentValue);
    if (data.purchaseDate !== undefined) updateData.purchaseDate = data.purchaseDate ? new Date(data.purchaseDate) : null;

    // Compute a focused diff — only fields that actually changed. Storing
    // the unchanged fields too would bloat the history table and obscure
    // the signal. `description`, `remarks`, `pictures` are excluded from the
    // diff because they're verbose / not signal-bearing for the audit view
    // (pictures get their own PHOTO_ADDED / PHOTO_REMOVED events).
    const TRACKED = ['name', 'category', 'assetType', 'departmentId', 'companyId', 'ownership', 'location', 'custodianId', 'condition', 'purchaseValue', 'currentValue', 'purchaseDate'] as const;
    const diff: Record<string, { from: any; to: any }> = {};
    for (const key of TRACKED) {
      if (updateData[key] !== undefined && (asset as any)[key] !== updateData[key]) {
        diff[key] = { from: (asset as any)[key], to: updateData[key] };
      }
    }

    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.fixedAsset.update({
        where: { id },
        data: updateData,
        include: {
          department: true,
          custodian: { select: { id: true, name: true, email: true } },
          locationRef: { select: { id: true, name: true } },
          customValues: { include: { field: true } },
        },
      });

      // Step 6: write custom-field values inside the same transaction so
      // they're atomic with the asset update. Values for fields belonging to
      // categories other than this asset's are silently ignored (handled
      // inside customFields.setValues — defensive against stale frontends).
      if (data.customValues && typeof data.customValues === 'object') {
        await this.customFields.setValues(id, data.customValues);
      }

      // Only emit events when something actually changed. Stops a UI that
      // re-saves the form unchanged from polluting the timeline with empty
      // rows.
      if (Object.keys(diff).length > 0) {
        // Generic UPDATED row first — gives the audit view a single
        // chronological anchor with the full change set.
        await tx.fixedAssetEvent.create({
          data: {
            fixedAssetId: id,
            eventType: FixedAssetEventType.UPDATED,
            performedById: currentUser.id,
            diff: diff as Prisma.InputJsonValue,
          },
        });
        // Specialised events for the high-signal changes. The UI badges them
        // distinctly (transfer green, condition orange/red) so the operator
        // can scan the history fast.
        if (diff.custodianId) {
          await tx.fixedAssetEvent.create({
            data: {
              fixedAssetId: id,
              eventType: FixedAssetEventType.CUSTODIAN_TRANSFERRED,
              performedById: currentUser.id,
              diff: { custodianId: diff.custodianId } as Prisma.InputJsonValue,
            },
          });
        }
        if (diff.condition) {
          await tx.fixedAssetEvent.create({
            data: {
              fixedAssetId: id,
              eventType: FixedAssetEventType.CONDITION_CHANGED,
              performedById: currentUser.id,
              diff: { condition: diff.condition } as Prisma.InputJsonValue,
            },
          });
        }
      }

      // Fire-and-forget delete of orphaned media keys AFTER the DB
       // update commits. Storage failures don't roll back the DB —
       // they leave files on disk but the asset still saves cleanly.
       // (Orphan cleanup cron in v2 will mop up any leftovers from
       // failed deletes.)
       for (const k of [...removedPictureKeys, ...removedVideoKeys]) {
         this.storage.deleteObject(k).catch(() => undefined);
       }

      return updated;
    });
  }

  /**
   * Explicit custodian transfer. Updates the FK, logs an event, and fans out
   * notifications to both the OLD custodian ("X transferred away from you")
   * and the NEW custodian ("you're now responsible for FA-XXX").
   *
   * Why a dedicated endpoint instead of just letting PATCH change custodianId:
   *   - Semantics: transferring physical custody is a discrete business
   *     event, not a generic field edit. The audit log + notifications
   *     should reflect that — the inline-PATCH path can't carry a "reason"
   *     and forgets to notify the new custodian.
   *   - Race safety: two admins reassigning the same asset concurrently
   *     would both see the old custodian, both think they're transferring
   *     from User-A, when in reality only one wins. The conditional
   *     updateMany guard below ensures the second admin gets a clean 409
   *     so they can refresh + retry against the actual current state.
   *   - Required reason: the modal forces a reason string. Useful for
   *     audit traceability ("project handoff", "X is leaving", "lent for
   *     demo"). Generic PATCH has no slot for this.
   */
  async transferCustodian(
    currentUser: AuthenticatedUser,
    assetId: string,
    newCustodianId: string,
    reason: string,
  ): Promise<{ id: string; custodianId: string | null }> {
    if (!newCustodianId) {
      throw new BadRequestException('newCustodianId is required (use null via the generic PATCH to *unassign* — transfer means handing over to someone).');
    }
    if (!reason || !reason.trim()) {
      throw new BadRequestException('A reason is required for custodian transfers.');
    }

    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot transfer assets outside your departments');
    }

    if (asset.custodianId === newCustodianId) {
      throw new BadRequestException('That user is already the custodian of this asset.');
    }

    // findFirst + ASSIGNABLE_USER, not findUnique: a deactivated account passed
    // the old existence check, leaving an asset in the custody of someone who
    // can no longer sign in to hand it over.
    const newCustodian = await this.prisma.user.findFirst({
      where: { id: newCustodianId, ...ASSIGNABLE_USER },
      select: { id: true, name: true, email: true },
    });
    if (!newCustodian) {
      throw new NotFoundException('That user no longer exists or their account is deactivated.');
    }

    const oldCustodianId = asset.custodianId;
    const result = await this.prisma.$transaction(async (tx) => {
      // Conditional update: only succeeds if the custodian on disk is still
      // the one we read above. Loser gets count=0 → ConflictException.
      const guard = await tx.fixedAsset.updateMany({
        where: { id: assetId, custodianId: oldCustodianId ?? null },
        data: { custodianId: newCustodianId },
      });
      if (guard.count === 0) {
        throw new BadRequestException(
          'Asset custodian changed since you loaded the page — refresh and try again.'
        );
      }

      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: assetId,
          eventType: FixedAssetEventType.CUSTODIAN_TRANSFERRED,
          performedById: currentUser.id,
          diff: { custodianId: { from: oldCustodianId, to: newCustodianId } } as Prisma.InputJsonValue,
          notes: reason.trim(),
        },
      });

      return { id: assetId, custodianId: newCustodianId };
    });

    // Notifications fire after the transaction so failures here don't roll
    // back the transfer. Best-effort, matching how requests + dispositions
    // handle adjacent notifications.
    try {
      // To the NEW custodian — actionable "you have this now".
      await this.notifications.createNotification({
        userId: newCustodianId,
        type: NotificationType.INFO,
        title: `Asset assigned to you — ${asset.assetTag}`,
        message: `${currentUser.name} transferred ${asset.name} (${asset.assetTag}) to you. Reason: ${reason.trim()}`,
        relatedEntityId: assetId,
        relatedEntityType: 'FIXED_ASSET',
      });
      // To the OLD custodian — informational "no longer yours". Skip if
      // there was no previous custodian (initial assignment, not transfer).
      if (oldCustodianId && oldCustodianId !== newCustodianId) {
        await this.notifications.createNotification({
          userId: oldCustodianId,
          type: NotificationType.INFO,
          title: `Asset moved to someone else — ${asset.assetTag}`,
          message: `${asset.name} (${asset.assetTag}) was transferred from you to ${newCustodian.name}. Reason: ${reason.trim()}`,
          relatedEntityId: assetId,
          relatedEntityType: 'FIXED_ASSET',
        });
      }
    } catch {
      // Already logged inside NotificationsService — swallow so the API
      // response stays clean. The transfer itself succeeded.
    }

    return result;
  }

  /**
   * Step 8: Log a maintenance event + advance the next-due schedule.
   * - Writes a FixedAssetMaintenance row (the historical log).
   * - Logs MAINTENANCE_LOGGED on the asset's event timeline.
   * - If maintenanceIntervalDays is set, advances nextMaintenanceDueAt by
   *   that many days from today; otherwise leaves it alone (one-off service).
   * - Notifies the asset's custodian.
   */
  async logMaintenance(
    currentUser: AuthenticatedUser,
    assetId: string,
    body: { notes?: string },
  ) {
    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot log maintenance for assets outside your departments');
    }

    let nextDue: Date | null = null;
    if (asset.maintenanceIntervalDays && asset.maintenanceIntervalDays > 0) {
      nextDue = new Date(Date.now() + asset.maintenanceIntervalDays * 86400000);
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const logRow = await tx.fixedAssetMaintenance.create({
        data: {
          fixedAssetId: assetId,
          performedById: currentUser.id,
          notes: body.notes?.trim() || null,
          nextDueSnapshot: nextDue,
        },
      });
      if (nextDue) {
        // Bump the next-due AND reset all per-cycle reminder flags so the
        // cron sees the new window fresh. Without this reset, the
        // notifiedMaintenance14/7DaysBefore + lastMaintenanceDayNotifiedAt
        // flags from the *previous* cycle would suppress reminders for
        // the new cycle until manually unset.
        await tx.fixedAsset.update({
          where: { id: assetId },
          data: {
            nextMaintenanceDueAt: nextDue,
            notifiedMaintenance14DaysBefore: false,
            notifiedMaintenance7DaysBefore: false,
            lastMaintenanceDayNotifiedAt: null,
          },
        });
      } else {
        // One-off service (no interval set). Just clear the day-of flag
        // so any pending overdue spam stops; the 14/7 flags don't matter
        // without a future due date.
        await tx.fixedAsset.update({
          where: { id: assetId },
          data: { lastMaintenanceDayNotifiedAt: null },
        });
      }
      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: assetId,
          eventType: FixedAssetEventType.MAINTENANCE_LOGGED,
          performedById: currentUser.id,
          diff: { logId: logRow.id, nextDueAt: nextDue?.toISOString() ?? null } as Prisma.InputJsonValue,
          notes: body.notes?.trim() || null,
        },
      });
      return logRow;
    });

    // Notify custodian (best-effort).
    if (asset.custodianId) {
      try {
        await this.notifications.createNotification({
          userId: asset.custodianId,
          type: NotificationType.INFO,
          title: `Maintenance logged — ${asset.assetTag}`,
          message: `${currentUser.name} recorded maintenance on ${asset.name}${nextDue ? `. Next due ${nextDue.toDateString()}.` : '.'}`,
          relatedEntityId: assetId,
          relatedEntityType: 'FIXED_ASSET',
        });
      } catch (e) {
        // Best-effort: a notification must not fail the action that succeeded.
        // Logged rather than swallowed silently — a bare `catch {}` here meant
        // that if notifications started failing systematically, nobody would
        // ever find out.
        this.logger.warn(`Notification failed (non-fatal): ${(e as Error)?.message || e}`);
      }
    }

    return result;
  }

  /** Step 8: maintenance log history for an asset. */
  async getMaintenanceLog(assetId: string, currentUser?: AuthenticatedUser) {
    await this.assertAssetVisible(currentUser, assetId);
    return this.prisma.fixedAssetMaintenance.findMany({
      where: { fixedAssetId: assetId },
      orderBy: { performedAt: 'desc' },
      include: { performedBy: { select: { id: true, name: true, email: true } } },
      take: 100,
    });
  }

  /**
   * Step 7: PNG QR code encoding the asset detail URL. Uses the `qrcode`
   * npm package. Lazy-loaded so the dep is only required at runtime —
   * mirrors how the S3 adapter handles optional deps.
   */
  async generateQrPng(assetId: string, currentUser?: AuthenticatedUser): Promise<Buffer> {
    await this.assertAssetVisible(currentUser, assetId);
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: { id: true, assetTag: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');

    let QRCode: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require: qrcode is an optional dep, missing-module is caught below
      QRCode = require('qrcode');
    } catch {
      // Missing optional dependency — user-facing 503 rather than bubbling
      // as 500 so the frontend can surface a clear "feature unavailable"
      // message instead of a generic internal error.
      throw new ServiceUnavailableException(
        'QR generation is not available — the qrcode package is not installed on the server.'
      );
    }

    const appUrl = appBaseUrl();
    const target = `${appUrl}/asset/${asset.assetTag}`;
    return QRCode.toBuffer(target, {
      type: 'png',
      errorCorrectionLevel: 'M',
      width: 512,
      margin: 2,
    });
  }

  /**
   * Read-only timeline for an asset. Returns events newest-first, including
   * the performer's name + the optional structured diff for rendering.
   * Used by the History modal on the asset list.
   */
  async getHistory(assetId: string, currentUser?: AuthenticatedUser) {
    await this.assertAssetVisible(currentUser, assetId);
    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId }, select: { id: true } });
    if (!asset) throw new NotFoundException('Asset not found');
    return this.prisma.fixedAssetEvent.findMany({
      where: { fixedAssetId: assetId },
      orderBy: { createdAt: 'desc' },
      include: {
        performedBy: { select: { id: true, name: true, email: true } },
      },
      take: 200,
    });
  }

  /**
   * Upload a single photo for an asset.
   *
   * Why a dedicated endpoint instead of letting PATCH /fixed-assets/:id accept
   * the photo: file uploads need multipart/form-data, role-gated file-size
   * validation, and storage-adapter coordination — keeping it out of the
   * general PATCH keeps the surface small and lets the general PATCH stay
   * JSON-only (cleaner contract, easier to test).
   *
   * The asset MUST exist first (caller creates the asset, THEN adds photos).
   * This avoids the chicken-and-egg of "where does the photo live before
   * the asset has an id?" — we don't need a staging area.
   *
   * Department scope guards photo upload the same way it guards create/update:
   * an ADMIN can't upload photos to assets outside their administered depts.
   */
  async addPhoto(
    currentUser: AuthenticatedUser,
    assetId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string; size: number },
  ): Promise<{ key: string; url: string }> {
    if (!file || !file.buffer) {
      throw new BadRequestException('No file uploaded.');
    }
    if (!ALLOWED_PHOTO_MIMES.has(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported image type "${file.mimetype}". Allowed: ${[...ALLOWED_PHOTO_MIMES].join(', ')}.`
      );
    }
    // The MIME type is whatever the client claimed. Check the bytes too, as
    // the feedback and request attachments do — a renamed HTML or SVG file
    // otherwise went into the gallery as a "photo".
    if (!looksLikeImageOrVideo(file.buffer.subarray(0, IMAGE_VIDEO_HEAD_BYTES))) {
      throw new BadRequestException('That file does not look like a real image.');
    }
    if (file.size > MAX_PHOTO_BYTES) {
      throw new BadRequestException(
        `Photo is ${(file.size / 1024 / 1024).toFixed(1)}MB — max is ${MAX_PHOTO_BYTES / 1024 / 1024}MB.`
      );
    }

    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot edit assets outside your departments');
    }

    // Pick an extension from the original filename, fall back to mime-derived.
    const extFromName = (file.originalname || '').split('.').pop() || '';
    const ext = extFromName || file.mimetype.split('/')[1] || 'bin';
    const key = this.storage.generateKey(`fixed-assets/${assetId}`, ext);

    await this.storage.putObject(key, file.buffer, mimeForPath(key));

    // Append key to the asset's pictures[]. updateMany would let us guard
    // against concurrent modifications, but pictures is an array column and
    // Postgres doesn't accept array_append in Prisma's typed `data` shape —
    // so we read-modify-write inside a transaction with a row lock instead.
    await this.prisma.$transaction(async (tx) => {
      const fresh = await tx.fixedAsset.findUnique({ where: { id: assetId }, select: { pictures: true } });
      if (!fresh) {
        // Vanishingly rare: asset deleted between our pre-check and this tx.
        // Roll back the upload by deleting the just-stored object.
        await this.storage.deleteObject(key);
        throw new NotFoundException('Asset disappeared mid-upload');
      }
      const nextPictures = [...fresh.pictures, key];
      await tx.fixedAsset.update({
        where: { id: assetId },
        data: { pictures: nextPictures },
      });
      // Audit: every photo add lands on the timeline with the new key + the
      // original filename. Useful for "who added the broken cabinet photo?".
      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: assetId,
          eventType: FixedAssetEventType.PHOTO_ADDED,
          performedById: currentUser.id,
          diff: { key, originalName: file.originalname, size: file.size, mimetype: file.mimetype } as Prisma.InputJsonValue,
        },
      });
    });

    const url = await this.storage.getReadUrl(key);
    return { key, url };
  }

  /**
   * Remove one picture from the asset and (best-effort) delete the underlying
   * storage object. Best-effort delete means: if storage is briefly unreachable,
   * we still scrub the DB pointer so the user doesn't see a phantom photo.
   * The orphaned object can be GC'd later by a sweep job.
   */
  async removePhoto(
    currentUser: AuthenticatedUser,
    assetId: string,
    key: string,
  ): Promise<{ pictures: string[] }> {
    if (!key) throw new BadRequestException('Missing photo key.');

    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot edit assets outside your departments');
    }

    if (!asset.pictures.includes(key)) {
      // Already removed — treat as success (idempotent DELETE).
      return { pictures: asset.pictures };
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.fixedAsset.update({
        where: { id: assetId },
        data: { pictures: asset.pictures.filter((k) => k !== key) },
        select: { pictures: true },
      });
      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: assetId,
          eventType: FixedAssetEventType.PHOTO_REMOVED,
          performedById: currentUser.id,
          diff: { key } as Prisma.InputJsonValue,
        },
      });
      return next;
    });
    // Fire-and-forget storage delete — don't fail the request if this throws.
    // The DB pointer is gone; the orphaned object is GC'able later.
    this.storage.deleteObject(key).catch(() => undefined);
    return updated;
  }

  /**
   * List the photos for an asset, each enriched with a short-lived read URL.
   * Frontend gallery calls this on open instead of reading bare keys from
   * the asset record — that way URL generation only happens when the user
   * actually wants to look at photos, not on every list-page render.
   */
  async getPhotos(assetId: string, currentUser?: AuthenticatedUser): Promise<{ key: string; url: string }[]> {
    await this.assertAssetVisible(currentUser, assetId);
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: { pictures: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    return Promise.all(
      asset.pictures.map(async (key) => ({ key, url: await this.storage.getReadUrl(key) })),
    );
  }

  /**
   * Video upload — same shape as `addPhoto` so the controller can wire
   * a sibling multer endpoint. Separate column + bigger size cap (100MB
   * vs 10MB) and an audio/video MIME whitelist. Logs a PHOTO_ADDED event
   * type — we reuse the existing enum value because the audit timeline
   * doesn't need to differentiate (the storage key extension reveals it).
   *
   * Why a separate endpoint instead of widening `addPhoto`: the size cap
   * for multer needs to be different. Keeping them apart also makes it
   * trivial for ops to limit video uploads (e.g. per-role) without
   * affecting photos.
   */
  async addVideo(
    currentUser: AuthenticatedUser,
    assetId: string,
    file: { buffer: Buffer; mimetype: string; originalname: string; size: number },
  ): Promise<{ key: string; url: string }> {
    if (!file || !file.buffer) throw new BadRequestException('No file uploaded.');
    if (!ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported video type "${file.mimetype}". Allowed: ${[...ALLOWED_VIDEO_MIMES].join(', ')}.`
      );
    }
    // Same byte check as photos — the claimed MIME type proves nothing.
    if (!looksLikeImageOrVideo(file.buffer.subarray(0, IMAGE_VIDEO_HEAD_BYTES))) {
      throw new BadRequestException('That file does not look like a real video.');
    }
    if (file.size > MAX_VIDEO_BYTES) {
      throw new BadRequestException(
        `Video is ${(file.size / 1024 / 1024).toFixed(1)}MB — max is ${MAX_VIDEO_BYTES / 1024 / 1024}MB.`
      );
    }

    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot edit assets outside your departments');
    }

    const extFromName = (file.originalname || '').split('.').pop() || '';
    const ext = extFromName || file.mimetype.split('/')[1] || 'mp4';
    const key = this.storage.generateKey(`fixed-assets/${assetId}/videos`, ext);
    await this.storage.putObject(key, file.buffer, mimeForPath(key));

    await this.prisma.$transaction(async (tx) => {
      const fresh = await tx.fixedAsset.findUnique({ where: { id: assetId }, select: { videos: true } });
      if (!fresh) {
        await this.storage.deleteObject(key);
        throw new NotFoundException('Asset disappeared mid-upload');
      }
      await tx.fixedAsset.update({
        where: { id: assetId },
        data: { videos: [...fresh.videos, key] },
      });
      await tx.fixedAssetEvent.create({
        data: {
          fixedAssetId: assetId,
          eventType: FixedAssetEventType.PHOTO_ADDED,
          performedById: currentUser.id,
          diff: { key, originalName: file.originalname, size: file.size, mimetype: file.mimetype, kind: 'video' } as Prisma.InputJsonValue,
        },
      });
    });

    return { key, url: await this.storage.getReadUrl(key) };
  }

  async removeVideo(
    currentUser: AuthenticatedUser,
    assetId: string,
    key: string,
  ): Promise<{ videos: string[] }> {
    if (!key) throw new BadRequestException('Missing video key.');
    const asset = await this.prisma.fixedAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new NotFoundException('Asset not found');
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot edit assets outside your departments');
    }
    if (!asset.videos.includes(key)) {
      throw new NotFoundException('Video not found on this asset.');
    }

    const nextVideos = asset.videos.filter(k => k !== key);
    await this.prisma.fixedAsset.update({
      where: { id: assetId },
      data: { videos: nextVideos },
    });
    // Best-effort storage delete — keep DB authoritative.
    try { await this.storage.deleteObject(key); } catch {}
    await this.prisma.fixedAssetEvent.create({
      data: {
        fixedAssetId: assetId,
        eventType: FixedAssetEventType.PHOTO_REMOVED,
        performedById: currentUser.id,
        diff: { key, kind: 'video' } as Prisma.InputJsonValue,
      },
    });
    return { videos: nextVideos };
  }

  async getVideos(assetId: string, currentUser?: AuthenticatedUser): Promise<{ key: string; url: string }[]> {
    await this.assertAssetVisible(currentUser, assetId);
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: { videos: true },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    return Promise.all(
      asset.videos.map(async (key) => ({ key, url: await this.storage.getReadUrl(key) })),
    );
  }

  async exportCsv(currentUser: AuthenticatedUser, filters: any) {
    const result = await this.findAll(currentUser, { ...filters, take: 10000 }, { maxTake: 10000 });
    const header = escapeCsvRow(['Asset Tag', 'Name', 'Category', 'Type', 'Company', 'Ownership', 'Department', 'Location', 'Custodian', 'Condition', 'Purchase Value', 'Current Value', 'Purchase Date', 'Remarks']) + '\n';
    const rows = result.items.map((a: any) =>
      escapeCsvRow([
        a.assetTag,
        a.name,
        a.category,
        a.assetType,
        a.company?.name || '',
        a.ownership,
        a.department?.name || '',
        a.locationRef?.name ?? a.location,
        a.custodian?.name || 'Unassigned',
        a.condition,
        a.purchaseValue != null ? String(a.purchaseValue) : '',
        a.currentValue != null ? String(a.currentValue) : '',
        a.purchaseDate ? new Date(a.purchaseDate).toISOString().slice(0, 10) : '',
        a.remarks || '',
      ])
    ).join('\n');
    return header + rows;
  }

  /**
   * Dashboard tiles. Returns total + tangible/intangible split + value
   * totals + ownership split. Always computed across the full org for
   * SUPER_ADMIN; scoped by admin departments for ADMIN. Finance roles
   * get the full org view (they care about consolidated value).
   */
  async getStats(currentUser: AuthenticatedUser) {
    const adminDepts = getAdminDepartmentIds(currentUser);
    const where: any = adminDepts ? { departmentId: { in: adminDepts } } : {};

    // The maintenance/warranty attention counts must match what the asset
    // LIST returns for this user — the dashboards used to compute them by
    // filtering that very list (`/fixed-assets?take=500`). findAll scopes via
    // buildDepartmentScope (INVENTORY treated as global); reusing it here
    // keeps the counts byte-identical to the old client-side numbers. (It
    // only differs from getStats' own `where` for a FINANCE user that carries
    // a departmentId — and there we deliberately match the old list scope.)
    const listScope = buildDepartmentScope(currentUser, { globalRoles: [UserRole.INVENTORY] });

    // IST day boundaries for the maintenance/warranty attention counts below.
    // Bucketing matches the reminder cron + the old dashboard computation:
    // `< startToday` = the due date's calendar day is before today (overdue);
    // "due within N days" = day is today..today+N, i.e. the raw timestamp
    // falls in [startToday, startToday + (N+1) days). App is India-only and
    // date-only fields are stored at UTC midnight, so the boundary is pinned
    // to the IST calendar date (correct on any host TZ — see startOfDayIST).
    const startToday = startOfDayIST();
    const maintDue7End = new Date(startToday.getTime() + 8 * 86_400_000);
    const warrantyDue30End = new Date(startToday.getTime() + 31 * 86_400_000);

    // Disposed assets are off the books: they hold no book value and need no
    // maintenance or warranty attention. Both checks, as the depreciation
    // poster does — a hand-marked DISPOSED asset from before the disposal
    // endpoint has a null disposedAt. The counts (total, by condition) still
    // include them on purpose; the register lists them.
    const notDisposed = { disposedAt: null, condition: { not: AssetCondition.DISPOSED } };

    // Group-by counts (cheap aggregate queries). We fire them in parallel
    // so the dashboard tile loads in one round trip per type.
    const [
      total,
      tangible,
      intangible,
      owned,
      shared,
      working,
      needsRepair,
      damaged,
      disposed,
      valueAgg,
      maintenanceOverdue,
      maintenanceDue7,
      warrantyExpired,
      warrantyDue30,
    ] = await Promise.all([
      this.prisma.fixedAsset.count({ where }),
      this.prisma.fixedAsset.count({ where: { ...where, assetType: 'TANGIBLE' } }),
      this.prisma.fixedAsset.count({ where: { ...where, assetType: 'INTANGIBLE' } }),
      this.prisma.fixedAsset.count({ where: { ...where, ownership: 'OWNED' } }),
      this.prisma.fixedAsset.count({ where: { ...where, ownership: 'SHARED' } }),
      this.prisma.fixedAsset.count({ where: { ...where, condition: 'WORKING' } }),
      this.prisma.fixedAsset.count({ where: { ...where, condition: 'NEEDS_REPAIR' } }),
      this.prisma.fixedAsset.count({ where: { ...where, condition: 'DAMAGED' } }),
      this.prisma.fixedAsset.count({ where: { ...where, condition: 'DISPOSED' } }),
      this.prisma.fixedAsset.aggregate({
        where: { ...where, ...notDisposed },
        _sum: { purchaseValue: true, currentValue: true },
      }),
      // Maintenance: overdue (due-day before today) + due within 7 days.
      this.prisma.fixedAsset.count({ where: { ...listScope, ...notDisposed, nextMaintenanceDueAt: { lt: startToday } } }),
      this.prisma.fixedAsset.count({ where: { ...listScope, ...notDisposed, nextMaintenanceDueAt: { gte: startToday, lt: maintDue7End } } }),
      // Warranty: already expired + expiring within 30 days.
      this.prisma.fixedAsset.count({ where: { ...listScope, ...notDisposed, warrantyExpiresAt: { lt: startToday } } }),
      this.prisma.fixedAsset.count({ where: { ...listScope, ...notDisposed, warrantyExpiresAt: { gte: startToday, lt: warrantyDue30End } } }),
    ]);

    // By-company breakdown — gives the dashboard a "where does our portfolio
    // sit" tile. Limited to top 10 by count to keep the response small.
    const byCompany = await this.prisma.fixedAsset.groupBy({
      by: ['companyId'],
      where: { ...where, companyId: { not: null } },
      _count: { _all: true },
      _sum: { currentValue: true },
    });
    const companyIds = byCompany.map(r => r.companyId).filter(Boolean) as string[];
    const companies = companyIds.length > 0
      ? await this.prisma.company.findMany({
          where: { id: { in: companyIds } },
          select: { id: true, name: true, isOwn: true },
        })
      : [];
    const companyMap = new Map(companies.map(c => [c.id, c]));
    const byCompanyRows = byCompany.map(r => ({
      companyId: r.companyId,
      name: companyMap.get(r.companyId!)?.name || '—',
      isOwn: companyMap.get(r.companyId!)?.isOwn ?? false,
      count: r._count._all,
      currentValue: r._sum.currentValue,
    })).sort((a, b) => b.count - a.count);

    return {
      total,
      byType: { tangible, intangible },
      byOwnership: { owned, shared },
      byCondition: { working, needsRepair, damaged, disposed },
      totalPurchaseValue: valueAgg._sum.purchaseValue ?? 0,
      totalCurrentValue: valueAgg._sum.currentValue ?? 0,
      byCompany: byCompanyRows,
      // Attention counts the Finance + Inventory dashboards used to compute
      // by pulling the full asset list (?take=500) and filtering client-side.
      maintenanceOverdue,
      maintenanceDue7,
      warrantyExpired,
      warrantyDue30,
    };
  }
}

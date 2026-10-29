import { Injectable, Logger, BadRequestException, ForbiddenException, NotFoundException, OnModuleInit } from '@nestjs/common';
import { PrismaClient, DepreciationMethod, AssetCategory, AssetCondition, UserRole, Prisma } from '@prisma/client';
import { CATEGORY_DEPRECIATION_DEFAULTS } from './category-depreciation-defaults';
import { AuthenticatedUser } from '../common/interfaces';
import { escapeCsvRow } from '../common/utils/csv-escape.util';
import { getAdminDepartmentIds } from '../common/utils/department-scope.util';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Depreciation engine.
 *
 * Responsibilities (in order of importance):
 *   1. `postPeriod` — the workhorse. Walks every depreciable asset and writes
 *      a `DepreciationEntry` for the given accounting month. Idempotent: re-
 *      running for the same period is a clean no-op via the unique constraint
 *      on (assetId, periodEnd). Also catches up: if an asset's
 *      `depreciationStartDate` is several months back and no entries exist,
 *      this method writes ALL missing months in chronological order.
 *
 *   2. `previewForAsset` — read-only "what would tomorrow's posting be?"
 *      query for the asset details modal. Doesn't write anything.
 *
 *   3. `getEntries` — timeline view for the asset history modal.
 *
 *   4. `applyCategoryDefaults` — used at asset creation to auto-fill
 *      depreciation fields from CategoryDepreciationDefault so Finance
 *      doesn't have to type useful-life / method / salvage per asset.
 *
 * Math reference (per-period amount, where period = 1 month):
 *
 *   STRAIGHT_LINE   : depreciable = purchaseValue - salvageValue
 *                     monthlyAmount = depreciable / usefulLifeMonths
 *                     (last period rounds away any decimal drift so the
 *                      asset lands exactly at salvageValue.)
 *
 *   DECLINING_BALANCE / WRITTEN_DOWN_VALUE :
 *                     annualRate = 1 / usefulLifeYears
 *                     monthlyRate = annualRate / 12
 *                     monthlyAmount = currentBookValue × monthlyRate
 *                     (asset never goes below salvageValue — capped at floor)
 *
 *   DOUBLE_DECLINING :
 *                     same as DECLINING_BALANCE but with 2× the rate.
 *
 *   NONE            : no entry written (asset is non-depreciable).
 */
@Injectable()
export class DepreciationService implements OnModuleInit {
  private readonly logger = new Logger(DepreciationService.name);

  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
  ) {}

  async onModuleInit() {
    const seeded = await this.ensureCategoryDefaults();
    // Repair existing assets too, not just the defaults table.
    //
    // Seeding the defaults only helps assets created AFTERWARDS, because
    // `getDefaultsPayloadForCategory` is consulted at creation time only. So
    // every asset already in the database keeps its NULL config and stays
    // excluded by `postPeriod`'s filter forever. Leaving that as a manual
    // endpoint call meant depreciation stayed silently broken on any
    // environment where nobody remembered to run it — which is the same
    // failure the empty defaults table caused in the first place.
    //
    // Safe to do unattended: it only ever fills fields that are NULL. A
    // deliberate opt-out is `depreciationMethod: NONE`, which is non-null and
    // therefore untouched, and a blank form in the UI already inherits the
    // defaults — so NULL unambiguously means "never configured", not "off".
    // The manual endpoint stays for previewing and re-running.
    const repaired = await this.backfillMissingDefaults(null, false);
    if (repaired.updated > 0) {
      this.logger.log(
        `Repaired depreciation config on ${repaired.updated} existing asset(s) on boot` +
          (repaired.skippedNoDefault
            ? `, ${repaired.skippedNoDefault} skipped (no category default)`
            : '') +
          `${seeded > 0 ? ` — the defaults table was empty until this boot` : ''}`,
      );
    }
  }

  /**
   * Create any missing `CategoryDepreciationDefault` row on boot.
   *
   * These defaults only existed in `prisma/seed.ts`, and `migrate deploy`
   * doesn't run the seed — so a migrated database had an empty table, every
   * asset was created without `usefulLifeMonths` / `depreciationMethod` /
   * `depreciationStartDate`, and `postPeriod` skipped all of them as
   * ineligible. Depreciation silently never ran for a single asset.
   *
   * Deliberately create-only: an existing row is left exactly as it is, so a
   * Finance override made in the UI is never reverted by a restart. That also
   * makes this safe to run on every boot.
   */
  async ensureCategoryDefaults(): Promise<number> {
    try {
      const existing = await this.prisma.categoryDepreciationDefault.findMany({
        select: { category: true },
      });
      const have = new Set(existing.map((r) => r.category));
      const missing = CATEGORY_DEPRECIATION_DEFAULTS.filter((d) => !have.has(d.category));
      if (missing.length === 0) return 0;

      await this.prisma.categoryDepreciationDefault.createMany({
        data: missing,
        skipDuplicates: true,
      });
      this.logger.log(
        `Seeded ${missing.length} missing category depreciation default(s): ` +
          missing.map((m) => m.category).join(', '),
      );
      return missing.length;
    } catch (e: any) {
      // Never take the app down over this. A missing default means assets
      // don't depreciate — bad, but not worth refusing to boot, and the
      // likeliest cause is the table not existing yet mid-migration.
      this.logger.warn(`Could not ensure category depreciation defaults: ${e?.message || e}`);
      return 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // The auditor's schedule
  // ---------------------------------------------------------------------------

  /**
   * The depreciation schedule as CSV — the file an accountant actually asks
   * for, per asset per period, with the running totals already worked out.
   *
   * Fixed Assets could already export its register; depreciation could not, so
   * the only way to get these numbers out was to read them off screen one
   * asset at a time. Scoped to a date range because the question is almost
   * always "what did we charge in FY 2026-27", not "everything ever".
   *
   * `escapeCsvRow` is the shared helper the fixed-asset export uses, so a
   * comma in an asset name can't shift the columns.
   */
  async exportScheduleCsv(filters: { from?: string; to?: string } = {}) {
    const from = filters.from ? new Date(filters.from) : undefined;
    const to = filters.to ? new Date(filters.to) : undefined;
    if (from && Number.isNaN(from.getTime())) throw new BadRequestException('"from" is not a valid date.');
    if (to && Number.isNaN(to.getTime())) throw new BadRequestException('"to" is not a valid date.');

    // Hard ceiling on an export with no date range. The range is optional and
    // the question is almost always "what did we charge in FY 2026-27" — but
    // with it omitted this selected every entry ever written, which is assets x
    // months and grows without limit. One forgetful click on a mature register
    // builds the whole table in memory and streams it as one response.
    //
    // A cap rather than a rejection: an unbounded export still works, it just
    // returns the most RECENT slice. Which is why the capped query sorts
    // descending — the CSV reads oldest-first, so taking the first 50,000 rows
    // of an ascending sort would hand back the oldest history and silently drop
    // the periods an accountant is actually asking about. It is reversed below
    // so the file still reads in date order either way.
    const EXPORT_ROW_CAP = 50_000;
    const bounded = Boolean(from || to);

    const entries = await this.prisma.depreciationEntry.findMany({
      where: {
        ...(from || to
          ? { periodEnd: { ...(from && { gte: startOfMonth(from) }), ...(to && { lte: endOfMonth(to) }) } }
          : {}),
      },
      ...(bounded ? {} : { take: EXPORT_ROW_CAP }),
      orderBy: bounded
        ? [{ periodEnd: 'asc' }, { assetId: 'asc' }]
        : [{ periodEnd: 'desc' }, { assetId: 'asc' }],
      select: {
        periodStart: true, periodEnd: true, amount: true,
        accumulatedAfter: true, bookValueAfter: true, method: true,
        isOpeningBalance: true, notes: true,
        postedBy: { select: { name: true } },
        asset: {
          select: {
            assetTag: true, name: true, category: true, purchaseValue: true,
            department: { select: { name: true } },
            disposedAt: true,
          },
        },
      },
    });

    // Restore date order for the file. The capped (no-range) query sorted
    // descending so the cap kept the newest periods; the CSV still has to read
    // oldest-first like the bounded one, or the two exports disagree on layout.
    if (!bounded) entries.reverse();

    const header = escapeCsvRow([
      'Asset Tag', 'Asset', 'Category', 'Department',
      'Period Start', 'Period End',
      'Cost', 'Opening Book Value', 'Depreciation', 'Accumulated', 'Closing Book Value',
      'Method', 'Opening Balance Entry', 'Disposed', 'Posted By', 'Notes',
    ]) + '\n';

    const rows = entries.map((e) => {
      // Opening book value is derived rather than stored: closing + this
      // period's charge. Cheaper than another column on every row, and it can
      // never disagree with the two numbers either side of it.
      const closing = toDec(e.bookValueAfter);
      const charge = toDec(e.amount);
      const opening = closing.plus(charge);
      return escapeCsvRow([
        e.asset.assetTag,
        e.asset.name,
        e.asset.category,
        e.asset.department?.name ?? '',
        e.periodStart.toISOString().slice(0, 10),
        e.periodEnd.toISOString().slice(0, 10),
        e.asset.purchaseValue != null ? Number(e.asset.purchaseValue).toFixed(2) : '',
        opening.toFixed(2),
        charge.toFixed(2),
        toDec(e.accumulatedAfter).toFixed(2),
        closing.toFixed(2),
        e.method,
        e.isOpeningBalance ? 'YES' : '',
        e.asset.disposedAt ? e.asset.disposedAt.toISOString().slice(0, 10) : '',
        e.postedBy?.name ?? 'system (cron)',
        e.notes ?? '',
      ]);
    });

    return header + rows.join('\n') + (rows.length ? '\n' : '');
  }

  // ---------------------------------------------------------------------------
  // Disposal and opening balances
  // ---------------------------------------------------------------------------

  /**
   * Dispose of an asset: sold, scrapped or written off.
   *
   * Three things have to happen together, which is why this is one endpoint
   * rather than "edit the condition field":
   *
   *   1. Depreciation is brought up to date FIRST, to the month of disposal.
   *      Otherwise the book value you're measuring the gain against is stale
   *      by however many months the cron hasn't covered yet.
   *   2. The book value is SNAPSHOT. `currentValue` can move afterwards (a
   *      correction, a re-post), and the gain/loss your accountant filed must
   *      not silently change with it.
   *   3. Future depreciation stops — the posting filter excludes disposed
   *      assets, which it previously did not.
   *
   * gainLoss = proceeds − bookValueAtDisposal. Positive is a gain, negative a
   * loss; proceeds of 0 is the scrapped case and gives a loss equal to
   * whatever book value was left.
   */
  async disposeAsset(
    currentUser: AuthenticatedUser,
    assetId: string,
    input: { proceeds?: number | null; disposedOn?: string | null; note?: string | null },
  ) {
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: {
        id: true, assetTag: true, name: true, condition: true, disposedAt: true,
        purchaseValue: true, currentValue: true, depreciationMethod: true,
        usefulLifeMonths: true, depreciationStartDate: true, salvageValue: true,
        departmentId: true,
      },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    // Department scope — the same rule update/transfer apply. A dept-scoped
    // ADMIN could otherwise write off any asset in the organisation.
    // SUPER_ADMIN/FINANCE (adminDepts === null) are unrestricted.
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(asset.departmentId)) {
      throw new ForbiddenException('Cannot dispose of assets outside your departments');
    }
    if (asset.disposedAt) {
      throw new BadRequestException(
        `${asset.assetTag} was already disposed on ${asset.disposedAt.toISOString().slice(0, 10)}.`,
      );
    }

    const disposedOn = input.disposedOn ? new Date(input.disposedOn) : new Date();
    if (Number.isNaN(disposedOn.getTime())) {
      throw new BadRequestException('Disposal date is not a valid date.');
    }
    if (disposedOn.getTime() > Date.now()) {
      throw new BadRequestException('Disposal date cannot be in the future.');
    }
    const proceeds = input.proceeds != null ? toDec(input.proceeds) : toDec(0);
    if (proceeds.lessThan(0)) {
      throw new BadRequestException('Disposal proceeds cannot be negative.');
    }

    // Bring depreciation up to the disposal month before measuring the gain,
    // but never post beyond it. Skipped when posting is switched off — in that
    // case the book value on record is what Finance has chosen to work with.
    const { enabled } = await this.getConfig();
    if (enabled) {
      try {
        // Reuses the same catch-up walker the cron uses, capped at the disposal
        // month so nothing posts past the date the lab stopped owning it.
        await this.postCatchUpForAsset(
          {
            id: asset.id,
            assetTag: asset.assetTag,
            purchaseValue: asset.purchaseValue,
            currentValue: asset.currentValue,
            salvageValue: asset.salvageValue,
            usefulLifeMonths: asset.usefulLifeMonths,
            depreciationMethod: asset.depreciationMethod,
            depreciationStartDate: asset.depreciationStartDate,
          },
          startOfMonth(disposedOn),
          currentUser.id,
        );
      } catch (e: any) {
        this.logger.warn(
          `Could not bring ${asset.assetTag} up to date before disposal: ${e?.message || e}. ` +
            'Proceeding with the book value on record.',
        );
      }
    }

    const fresh = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: { currentValue: true, purchaseValue: true },
    });
    const bookValue = toDec(fresh?.currentValue ?? fresh?.purchaseValue ?? 0);
    const gainLoss = proceeds.minus(bookValue);

    // Conditional on disposedAt still being null: the check above is a plain
    // read, so two clicks (or two people) racing through it would both
    // dispose and the second would overwrite the first's proceeds and gain/loss.
    const claimed = await this.prisma.fixedAsset.updateMany({
      where: { id: assetId, disposedAt: null },
      data: {
        condition: AssetCondition.DISPOSED,
        disposedAt: disposedOn,
        disposedById: currentUser.id,
        disposalProceeds: proceeds,
        disposalBookValue: bookValue,
        disposalGainLoss: gainLoss,
        disposalNote: input.note?.trim() || null,
      },
    });
    if (claimed.count === 0) {
      throw new BadRequestException(`${asset.assetTag} was already disposed — refresh to see it.`);
    }
    const updated = await this.prisma.fixedAsset.findUniqueOrThrow({
      where: { id: assetId },
      select: {
        id: true, assetTag: true, name: true, disposedAt: true,
        disposalProceeds: true, disposalBookValue: true, disposalGainLoss: true,
        disposalNote: true,
      },
    });

    this.logger.log(
      `${updated.assetTag} disposed by ${currentUser.email ?? currentUser.id}: ` +
        `proceeds ${proceeds.toFixed(2)}, book value ${bookValue.toFixed(2)}, ` +
        `${gainLoss.greaterThanOrEqualTo(0) ? 'gain' : 'loss'} ${gainLoss.abs().toFixed(2)}`,
    );

    return {
      ...updated,
      proceeds: Number(proceeds),
      bookValueAtDisposal: Number(bookValue),
      gainLoss: Number(gainLoss),
      outcome: gainLoss.greaterThan(0) ? 'GAIN' : gainLoss.lessThan(0) ? 'LOSS' : 'BREAK_EVEN',
    };
  }

  /**
   * Record what an asset had already depreciated BEFORE it existed here.
   *
   * Assets bought before go-live otherwise start at full cost with nothing
   * accumulated, overstating the register — and you cannot fix that by editing
   * `currentValue` alone, because the catch-up loop resumes from the newest
   * ENTRY and would happily re-post every historical month on top.
   *
   * So the opening figure is written as one real, flagged entry dated the month
   * before depreciation resumes. Catch-up then picks up from it for free, and
   * the timeline shows the auditor where the opening number came from instead
   * of starting with an unexplained jump.
   */
  async setOpeningBalance(
    currentUser: AuthenticatedUser,
    assetId: string,
    input: { accumulated: number; asOf: string },
  ) {
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: {
        id: true, assetTag: true, purchaseValue: true, salvageValue: true,
        depreciationMethod: true,
      },
    });
    if (!asset) throw new NotFoundException('Asset not found');
    if (asset.purchaseValue == null) {
      throw new BadRequestException(
        `${asset.assetTag} has no purchase value, so there is nothing to depreciate against. Set the cost first.`,
      );
    }

    const existing = await this.prisma.depreciationEntry.findFirst({
      where: { assetId, isOpeningBalance: true },
      select: { id: true, periodEnd: true },
    });
    if (existing) {
      throw new BadRequestException(
        `${asset.assetTag} already has an opening balance dated ` +
          `${existing.periodEnd.toISOString().slice(0, 10)}. Opening balances are set once; ` +
          'post a correcting entry instead of replacing it.',
      );
    }
    const posted = await this.prisma.depreciationEntry.count({ where: { assetId } });
    if (posted > 0) {
      throw new BadRequestException(
        `${asset.assetTag} already has ${posted} posted period(s), so an opening balance would ` +
          'double-count. Opening balances are for assets that have never been posted here.',
      );
    }

    const accumulated = toDec(input.accumulated);
    const purchase = toDec(asset.purchaseValue);
    const salvage = toDec(asset.salvageValue ?? 0);
    if (accumulated.lessThan(0)) {
      throw new BadRequestException('Accumulated depreciation cannot be negative.');
    }
    const maxDepreciable = purchase.minus(salvage);
    if (accumulated.greaterThan(maxDepreciable)) {
      throw new BadRequestException(
        `Accumulated depreciation cannot exceed cost minus salvage ` +
          `(${maxDepreciable.toFixed(2)}) — that would take the asset below its salvage value.`,
      );
    }

    const asOf = new Date(input.asOf);
    if (Number.isNaN(asOf.getTime())) {
      throw new BadRequestException('The "as of" date is not a valid date.');
    }
    const periodEnd = endOfMonth(asOf);
    const bookAfter = purchase.minus(accumulated);

    await this.prisma.$transaction([
      this.prisma.depreciationEntry.create({
        data: {
          assetId,
          periodStart: startOfMonth(asOf),
          periodEnd,
          amount: toDec(0), // the charge itself belongs to periods before this system
          accumulatedAfter: accumulated,
          bookValueAfter: bookAfter,
          method: asset.depreciationMethod ?? DepreciationMethod.STRAIGHT_LINE,
          postedById: currentUser.id,
          isOpeningBalance: true,
          notes:
            `Opening balance carried in from before this system: ` +
            `${accumulated.toFixed(2)} accumulated as at ${periodEnd.toISOString().slice(0, 10)}.`,
        },
      }),
      this.prisma.fixedAsset.update({
        where: { id: assetId },
        data: { currentValue: bookAfter },
      }),
    ]);

    this.logger.log(
      `Opening balance set on ${asset.assetTag} by ${currentUser.email ?? currentUser.id}: ` +
        `${accumulated.toFixed(2)} accumulated, book value ${bookAfter.toFixed(2)}`,
    );

    return {
      assetTag: asset.assetTag,
      accumulated: Number(accumulated),
      bookValue: Number(bookAfter),
      asOf: periodEnd.toISOString().slice(0, 10),
    };
  }

  // ---------------------------------------------------------------------------
  // The master switch
  // ---------------------------------------------------------------------------

  /**
   * Read the on/off switch, creating the single config row on first use.
   *
   * Defaults to ENABLED: a lab that never touches this setting should get
   * depreciation, since that's the statutory default for anything on the
   * books. Turning it off is the deliberate act.
   */
  async getConfig(): Promise<{
    enabled: boolean;
    changedAt: Date | null;
    changedByName: string | null;
    note: string | null;
  }> {
    let row = await this.prisma.depreciationConfig.findFirst({
      include: { changedBy: { select: { name: true } } },
    });
    if (!row) {
      await this.prisma.depreciationConfig.create({ data: { enabled: true } });
      row = await this.prisma.depreciationConfig.findFirst({
        include: { changedBy: { select: { name: true } } },
      });
    }
    return {
      enabled: row!.enabled,
      changedAt: row!.changedAt,
      changedByName: row!.changedBy?.name ?? null,
      note: row!.note,
    };
  }

  /**
   * Flip the switch.
   *
   * Turning it off does NOT delete anything already posted — those entries are
   * the audit trail, and a period that was genuinely charged stays charged.
   * Turning it back on lets the normal catch-up loop fill in the months that
   * were missed, which is deliberate (the assets did lose value meanwhile) but
   * can produce several months of entries in one go, so the UI says so before
   * you confirm.
   */
  async setConfig(
    currentUser: AuthenticatedUser,
    enabled: boolean,
    note?: string,
  ): Promise<{ enabled: boolean; changedAt: Date | null; changedByName: string | null; note: string | null }> {
    await this.getConfig(); // ensure the row exists
    const row = await this.prisma.depreciationConfig.findFirst({ select: { id: true } });
    await this.prisma.depreciationConfig.update({
      where: { id: row!.id },
      data: {
        enabled,
        changedAt: new Date(),
        changedById: currentUser.id,
        note: note?.trim() || null,
      },
    });
    this.logger.log(
      `Depreciation posting ${enabled ? 'ENABLED' : 'DISABLED'} by ${currentUser.email ?? currentUser.id}` +
        (note ? ` — ${note.trim()}` : ''),
    );

    // Tell the other side. Both Finance and Associate Finance can flip this,
    // so whoever didn't flip it needs to know — a colleague who finds a month
    // with no depreciation charge should not have to go digging for the reason.
    // Best-effort: the setting is already saved, and a notification hiccup
    // must not fail an operation that committed.
    try {
      const audience = await this.prisma.user.findMany({
        where: {
          id: { not: currentUser.id },
          role: { in: [UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE, UserRole.SUPER_ADMIN] },
          deletedAt: null,
          isActive: true,
        },
        select: { id: true },
      });
      if (audience.length > 0) {
        await this.notifications.createManyNotifications(
          audience.map((u) => ({
            userId: u.id,
            // WARNING for off, INFO for on: switching it off is the state
            // somebody may need to act on or query.
            type: enabled ? ('INFO' as const) : ('WARNING' as const),
            // A STABLE key, not a row id. Desktop banners collapse by
            // `<relatedEntityType>:<relatedEntityId>` (NotificationsService),
            // and this notification has no entity of its own — so every toggle
            // arrived untagged and stacked as its own popup. Five of them in a
            // row is what a Finance user actually saw. Keyed on the switch
            // itself, the newest banner replaces the older one, which is also
            // the honest thing to show: only the current state matters. The
            // type is deliberately not one the click-target switch knows, so
            // the in-app card stays inert rather than navigating nowhere.
            relatedEntityType: 'DEPRECIATION_SETTING',
            relatedEntityId: 'depreciation-posting',
            title: `Depreciation posting turned ${enabled ? 'on' : 'off'}`,
            // Does NOT restate the title. The title already says what happened;
            // a body that repeats it burns the whole desktop-banner budget on
            // words the reader just read, and the clip then drops the only new
            // information — who did it and why. Leads with the actor and the
            // reason instead.
            message:
              `${currentUser.name} turned it ${enabled ? 'on' : 'off'}` +
              (note?.trim() ? ` — "${note.trim()}".` : '.') +
              (enabled
                ? ' The next run will also post any months missed while it was off.'
                : ' No new depreciation will be posted until it is turned back on. Entries already posted are unchanged.'),
          })),
        );
      }
    } catch (e: any) {
      this.logger.warn(`Could not notify finance about the depreciation switch: ${e?.message || e}`);
    }

    return this.getConfig();
  }

  /**
   * Repair assets that were created while `CategoryDepreciationDefault` was
   * empty, and so have no depreciation configuration at all.
   *
   * `ensureCategoryDefaults` fixes the defaults TABLE, and
   * `getDefaultsPayloadForCategory` is only consulted at asset-creation time —
   * so every asset already in the database keeps its NULL `usefulLifeMonths` /
   * `depreciationMethod` / `depreciationStartDate` and stays permanently
   * excluded by `postPeriod`'s eligibility filter. Seeding the defaults alone
   * therefore fixes depreciation only for assets created from then on, which
   * is invisible on a database that happens to hold no assets yet.
   *
   * Only ever fills a field that is NULL. An asset Finance has already
   * configured — including one deliberately opted out with
   * `depreciationMethod: NONE` — is left completely alone, so this is safe to
   * re-run and cannot quietly restart depreciation on something switched off
   * on purpose.
   *
   * `depreciationStartDate` falls back to the asset's own `purchaseDate` and
   * then to its `createdAt` — the date it entered the register. It does NOT
   * invent a `purchaseDate`: that's a financial fact and stays null if unknown.
   *
   * Runs automatically on boot (see `onModuleInit`) so no environment depends
   * on somebody remembering to call it. The endpoint remains for previewing
   * what it would do and for re-running after a category default changes.
   *
   * @param dryRun  report what would change without writing anything. Defaults
   *                to true for the HTTP caller, because that touches financial
   *                records and the honest default there is "show me first".
   *                The boot path passes false deliberately.
   */
  async backfillMissingDefaults(
    postedById: string | null,
    dryRun = true,
  ): Promise<{
    dryRun: boolean;
    scanned: number;
    updated: number;
    skippedNoDefault: number;
    changes: Array<{ assetTag: string; category: string; fills: string[] }>;
  }> {
    // Guarded the same way as `ensureCategoryDefaults`: this now runs on every
    // boot, and a broken repair must never stop the app from starting.
    try {
      return await this.runBackfill(postedById, dryRun);
    } catch (e: any) {
      this.logger.warn(`Depreciation backfill failed: ${e?.message || e}`);
      return { dryRun, scanned: 0, updated: 0, skippedNoDefault: 0, changes: [] };
    }
  }

  private async runBackfill(
    postedById: string | null,
    dryRun: boolean,
  ): Promise<{
    dryRun: boolean;
    scanned: number;
    updated: number;
    skippedNoDefault: number;
    changes: Array<{ assetTag: string; category: string; fills: string[] }>;
  }> {
    const candidates = await this.prisma.fixedAsset.findMany({
      where: {
        OR: [
          { usefulLifeMonths: null },
          { depreciationMethod: null },
          { depreciationStartDate: null },
        ],
      },
      select: {
        id: true, assetTag: true, category: true,
        purchaseValue: true, purchaseDate: true, createdAt: true,
        usefulLifeMonths: true, salvageValue: true,
        depreciationMethod: true, depreciationStartDate: true,
      },
    });

    const defaults = await this.prisma.categoryDepreciationDefault.findMany();
    const byCategory = new Map(defaults.map((d) => [d.category, d]));

    const changes: Array<{ assetTag: string; category: string; fills: string[] }> = [];
    let updated = 0;
    let skippedNoDefault = 0;

    for (const asset of candidates) {
      const def = byCategory.get(asset.category);
      if (!def) {
        skippedNoDefault++;
        continue;
      }

      const data: Prisma.FixedAssetUpdateInput = {};
      const fills: string[] = [];

      if (asset.usefulLifeMonths == null) {
        data.usefulLifeMonths = def.usefulLifeMonths;
        fills.push(`usefulLifeMonths=${def.usefulLifeMonths}`);
      }
      if (asset.depreciationMethod == null) {
        data.depreciationMethod = def.depreciationMethod;
        fills.push(`depreciationMethod=${def.depreciationMethod}`);
      }
      if (asset.salvageValue == null && asset.purchaseValue != null) {
        const salvage = toDec(asset.purchaseValue).times(toDec(def.salvageValuePercent)).div(100);
        data.salvageValue = salvage;
        fills.push(`salvageValue=${salvage.toFixed(2)}`);
      }
      if (asset.depreciationStartDate == null) {
        const start = asset.purchaseDate ?? asset.createdAt;
        data.depreciationStartDate = start;
        fills.push(`depreciationStartDate=${start.toISOString().slice(0, 10)}`);
      }

      if (fills.length === 0) continue;

      if (!dryRun) {
        await this.prisma.fixedAsset.update({ where: { id: asset.id }, data });
      }
      updated++;
      // Cap the returned detail so a 10k-asset estate doesn't produce a
      // response nobody can read; the counts above still cover everything.
      if (changes.length < 200) {
        changes.push({ assetTag: asset.assetTag, category: asset.category, fills });
      }
    }

    this.logger.log(
      `${dryRun ? 'Would backfill' : 'Backfilled'} depreciation config on ${updated}/${candidates.length} ` +
        `asset(s)${skippedNoDefault ? `, ${skippedNoDefault} skipped (no category default)` : ''}` +
        `${postedById ? ` — requested by ${postedById}` : ''}`,
    );

    return { dryRun, scanned: candidates.length, updated, skippedNoDefault, changes };
  }

  /**
   * Post depreciation for every eligible asset up to (and including) the
   * given month. Eligibility = method != NONE, purchaseValue + usefulLife
   * + startDate all set, and book value > salvage value.
   *
   * @param asOf  any date inside the target month. The actual period closed
   *              is `[firstOfMonth, lastOfMonth]`. Defaults to "yesterday"
   *              so a 1st-of-month cron fires for the previous month.
   * @param postedById  user id stamped on the entries. Null = cron.
   */
  async postPeriod(asOf: Date = previousMonthAnchor(), postedById: string | null = null) {
    const targetMonth = startOfMonth(asOf);

    // The master switch is checked HERE rather than only in the cron, so that
    // the manual "Post now" button and any future caller are covered by the
    // same gate. Returns a normal (empty) result rather than throwing: a
    // disabled feature is not an error, and the cron logs it once a month.
    const { enabled } = await this.getConfig();
    if (!enabled) {
      this.logger.log(
        `Depreciation posting is disabled — skipping ${monthLabel(targetMonth)}. ` +
          'Nothing already posted is affected.',
      );
      // Same shape as the success path below, so no caller has to special-case
      // it beyond reading `disabled`.
      return {
        disabled: true,
        period: monthLabel(targetMonth),
        entriesPosted: 0,
        assetsAtSalvage: 0,
        alreadyPostedSkipped: 0,
        errored: 0,
      };
    }

    this.logger.log(`Posting depreciation for ${monthLabel(targetMonth)}`);

    // Eligible assets: depreciation configured + still above salvage.
    // We hand-pick fields rather than `include: { _all }` so memory stays
    // bounded even if 100k assets exist.
    const assets = await this.prisma.fixedAsset.findMany({
      where: {
        depreciationMethod: { not: DepreciationMethod.NONE },
        purchaseValue: { not: null },
        usefulLifeMonths: { not: null, gt: 0 },
        depreciationStartDate: { not: null, lte: endOfMonth(targetMonth) },
        // Stop at disposal. Without this a sold or scrapped asset kept
        // accruing a charge every month until it ground down to salvage
        // value — the register carried depreciation on things the lab no
        // longer owned. `condition` is checked as well as `disposedAt`
        // because an asset could have been marked DISPOSED by hand before
        // the disposal endpoint existed.
        disposedAt: null,
        condition: { not: AssetCondition.DISPOSED },
      },
      select: {
        id: true, assetTag: true,
        purchaseValue: true, currentValue: true, salvageValue: true,
        usefulLifeMonths: true, depreciationMethod: true,
        depreciationStartDate: true,
      },
    });

    let postedCount = 0;
    let skippedAtSalvage = 0;
    let skippedAlreadyPosted = 0;
    let errored = 0;

    for (const asset of assets) {
      try {
        const result = await this.postCatchUpForAsset(asset, targetMonth, postedById);
        postedCount += result.posted;
        skippedAtSalvage += result.skippedAtSalvage;
        skippedAlreadyPosted += result.skippedAlreadyPosted;
      } catch (e: any) {
        errored++;
        this.logger.error(`Asset ${asset.assetTag} failed: ${e?.message || e}`);
      }
    }

    this.logger.log(
      `Depreciation run complete: ${postedCount} entries written, ` +
      `${skippedAlreadyPosted} already-posted, ${skippedAtSalvage} at-salvage, ` +
      `${errored} errored.`,
    );

    return {
      disabled: false,
      period: monthLabel(targetMonth),
      entriesPosted: postedCount,
      assetsAtSalvage: skippedAtSalvage,
      alreadyPostedSkipped: skippedAlreadyPosted,
      errored,
    };
  }

  /**
   * What would the NEXT depreciation posting look like for this asset?
   * Used by the asset details modal to show "Est. next period: ₹1,234"
   * inline so Finance can sanity-check the math before the cron runs.
   * Doesn't write anything.
   */
  async previewForAsset(assetId: string) {
    const asset = await this.prisma.fixedAsset.findUnique({
      where: { id: assetId },
      select: {
        id: true, assetTag: true,
        purchaseValue: true, currentValue: true, salvageValue: true,
        usefulLifeMonths: true, depreciationMethod: true,
        depreciationStartDate: true,
      },
    });
    if (!asset) throw new NotFoundException('Asset not found');

    if (!isDepreciable(asset)) {
      return {
        depreciable: false,
        reason: this.reasonNotDepreciable(asset),
      };
    }

    // Walk from start to current month + 1 (the "next" period).
    const startMonth = startOfMonth(asset.depreciationStartDate!);
    const nextMonth = startOfMonth(new Date());
    const monthsElapsed = monthDiff(startMonth, nextMonth) + 1;

    const totalMonths = asset.usefulLifeMonths!;
    const remainingMonths = Math.max(0, totalMonths - monthsElapsed);

    // Use current values to project the next period amount.
    const currentBook = toDec(asset.currentValue ?? asset.purchaseValue!);
    const salvage = toDec(asset.salvageValue ?? 0);
    const nextAmount = this.computeMonthlyAmount({
      method: asset.depreciationMethod!,
      currentBookValue: currentBook,
      purchaseValue: toDec(asset.purchaseValue!),
      salvageValue: salvage,
      usefulLifeMonths: totalMonths,
      monthsElapsed,
    });

    return {
      depreciable: true,
      method: asset.depreciationMethod,
      currentBookValue: currentBook.toFixed(2),
      salvageValue: salvage.toFixed(2),
      monthsElapsed,
      remainingMonths,
      nextPeriodAmount: nextAmount.toFixed(2),
      projectedBookValueAfterNext: currentBook.minus(nextAmount).toFixed(2),
    };
  }

  /**
   * Full posting history for an asset. Drives the timeline modal.
   * Ordered newest-first so the modal renders most-recent at top
   * without sorting client-side.
   */
  async getEntries(assetId: string) {
    return this.prisma.depreciationEntry.findMany({
      where: { assetId },
      orderBy: { periodEnd: 'desc' },
      include: { postedBy: { select: { id: true, name: true } } },
    });
  }

  /**
   * Org-wide totals for the Finance dashboard tile. Returns sums for the
   * current financial year (April–March in India).
   */
  async getDashboardTotals() {
    const today = new Date();
    const fyStart = today.getMonth() >= 3
      ? new Date(today.getFullYear(), 3, 1)        // Apr of this calendar year
      : new Date(today.getFullYear() - 1, 3, 1);   // Apr of last calendar year

    const [fyEntries, allTimeAgg, bookValueAgg] = await Promise.all([
      this.prisma.depreciationEntry.aggregate({
        where: { periodEnd: { gte: fyStart } },
        _sum: { amount: true },
        _count: true,
      }),
      this.prisma.depreciationEntry.aggregate({
        _sum: { amount: true },
        _count: true,
      }),
      // Book value is what the lab still owns — a sold or scrapped asset's
      // last currentValue is not on the books any more. Same two checks as
      // the posting filter.
      this.prisma.fixedAsset.aggregate({
        where: { disposedAt: null, condition: { not: AssetCondition.DISPOSED } },
        _sum: { currentValue: true, purchaseValue: true },
      }),
    ]);

    return {
      financialYearStart: fyStart.toISOString(),
      fyDepreciation: Number(fyEntries._sum.amount ?? 0),
      fyEntries: fyEntries._count,
      allTimeDepreciation: Number(allTimeAgg._sum.amount ?? 0),
      allTimeEntries: allTimeAgg._count,
      // accumulated = purchase - current (across whole register)
      currentBookValue: Number(bookValueAgg._sum.currentValue ?? 0),
      purchaseValueTotal: Number(bookValueAgg._sum.purchaseValue ?? 0),
    };
  }

  // ---------------------------------------------------------------------------
  // Category defaults (used at asset creation)
  // ---------------------------------------------------------------------------

  async listCategoryDefaults() {
    return this.prisma.categoryDepreciationDefault.findMany({
      orderBy: { category: 'asc' },
    });
  }

  /**
   * Upsert defaults for one category. Finance hits this from the
   * Category Depreciation Defaults page.
   */
  async upsertCategoryDefault(category: AssetCategory, data: {
    usefulLifeMonths: number;
    salvageValuePercent?: number;
    depreciationMethod?: DepreciationMethod;
    legalReference?: string | null;
  }) {
    if (!data.usefulLifeMonths || data.usefulLifeMonths < 1) {
      throw new BadRequestException('usefulLifeMonths must be >= 1');
    }
    return this.prisma.categoryDepreciationDefault.upsert({
      where: { category },
      create: {
        category,
        usefulLifeMonths: data.usefulLifeMonths,
        salvageValuePercent: data.salvageValuePercent ?? 0,
        depreciationMethod: data.depreciationMethod ?? DepreciationMethod.STRAIGHT_LINE,
        legalReference: data.legalReference ?? null,
      },
      update: {
        usefulLifeMonths: data.usefulLifeMonths,
        ...(data.salvageValuePercent !== undefined && { salvageValuePercent: data.salvageValuePercent }),
        ...(data.depreciationMethod !== undefined && { depreciationMethod: data.depreciationMethod }),
        ...(data.legalReference !== undefined && { legalReference: data.legalReference }),
      },
    });
  }

  /**
   * Used by FixedAssetsService.create when the caller didn't supply
   * depreciation fields — auto-fill from the category default so new
   * assets land with sane settings out of the box.
   *
   * Returns a partial-update payload the caller spreads into the
   * `create` data. Empty object if no default exists for the category.
   */
  async getDefaultsPayloadForCategory(
    category: AssetCategory,
    purchaseValue: Prisma.Decimal | number | null | undefined,
    purchaseDate: Date | null | undefined,
  ): Promise<{
    usefulLifeMonths?: number;
    salvageValue?: Prisma.Decimal;
    depreciationMethod?: DepreciationMethod;
    depreciationStartDate?: Date;
  }> {
    const def = await this.prisma.categoryDepreciationDefault.findUnique({
      where: { category },
    });
    if (!def) return {};

    const salvageValue = purchaseValue != null
      ? toDec(purchaseValue).times(toDec(def.salvageValuePercent)).div(100)
      : null;

    // Use plain field names (not relation syntax) so the caller can spread
    // this into an unchecked create body. Caller's per-asset overrides
    // (passed via the spread that follows ours) win.
    //
    // The start date falls back to today when no purchase date is known.
    // Previously it was simply omitted, which left `depreciationStartDate`
    // NULL — and `previewForAsset` / `postPeriod` both treat a null start date
    // as "not depreciable" and skip the asset forever. So an asset with a
    // perfectly good value, useful life and method still never depreciated,
    // purely because nobody typed a purchase date. Measured on a real
    // intake-registered asset: life 120mo, straight-line, ₹2,400 salvage, and
    // `preview` answering `{ depreciable: false, reason: 'Depreciation start
    // date not set' }`.
    //
    // Deliberately does NOT invent a `purchaseDate` — that's a financial fact
    // and stays null if unknown. This only decides when depreciation begins,
    // and "from when it entered the register" is both defensible and far
    // better than silently never. Finance can correct either field afterwards.
    return {
      usefulLifeMonths: def.usefulLifeMonths,
      ...(salvageValue != null && { salvageValue }),
      depreciationMethod: def.depreciationMethod,
      depreciationStartDate: purchaseDate ?? new Date(),
    };
  }

  // ---------------------------------------------------------------------------
  // Internals — the actual depreciation math
  // ---------------------------------------------------------------------------

  /**
   * Catch-up loop for a single asset: walks from the last posted period (or
   * the asset's start date if no entries exist yet) up to + including
   * `targetMonth`, writing one entry per missing month.
   *
   * Each entry's `currentValue` snapshot is written into the FixedAsset
   * row inside the same transaction, so even if the cron is killed
   * mid-loop, what's been written stays consistent.
   */
  private async postCatchUpForAsset(
    asset: {
      id: string; assetTag: string;
      purchaseValue: Prisma.Decimal | null;
      currentValue: Prisma.Decimal | null;
      salvageValue: Prisma.Decimal | null;
      usefulLifeMonths: number | null;
      depreciationMethod: DepreciationMethod | null;
      depreciationStartDate: Date | null;
    },
    targetMonth: Date,
    postedById: string | null,
  ) {
    if (!isDepreciable(asset)) {
      return { posted: 0, skippedAtSalvage: 0, skippedAlreadyPosted: 0 };
    }

    const startMonth = startOfMonth(asset.depreciationStartDate!);
    if (startMonth > targetMonth) {
      // Asset's start date is in the future — nothing to post yet.
      return { posted: 0, skippedAtSalvage: 0, skippedAlreadyPosted: 0 };
    }

    // Latest entry tells us where to resume.
    const last = await this.prisma.depreciationEntry.findFirst({
      where: { assetId: asset.id },
      orderBy: { periodEnd: 'desc' },
      select: { periodEnd: true, accumulatedAfter: true, bookValueAfter: true },
    });

    // Resume at the month after the last one posted. `periodEnd` is a month-END
    // date, so this must not be day-arithmetic on it — see startOfNextMonth.
    const resumeMonth = last
      ? startOfNextMonth(last.periodEnd)
      : startMonth;

    if (resumeMonth > targetMonth) {
      // Already up-to-date for this asset.
      return { posted: 0, skippedAtSalvage: 0, skippedAlreadyPosted: 1 };
    }

    let currentBook = last ? toDec(last.bookValueAfter) : toDec(asset.purchaseValue!);
    let accumulated = last ? toDec(last.accumulatedAfter) : toDec(0);
    const salvage = toDec(asset.salvageValue ?? 0);
    const purchase = toDec(asset.purchaseValue!);
    let posted = 0;
    let skippedAtSalvage = 0;

    let cursor = resumeMonth;
    while (cursor <= targetMonth) {
      const monthsElapsedAtCursor = monthDiff(startMonth, cursor) + 1;

      let amount = this.computeMonthlyAmount({
        method: asset.depreciationMethod!,
        currentBookValue: currentBook,
        purchaseValue: purchase,
        salvageValue: salvage,
        usefulLifeMonths: asset.usefulLifeMonths!,
        monthsElapsed: monthsElapsedAtCursor,
      });

      // Pro-rata the FIRST period from the day the asset was actually put to
      // use. An asset that entered service on the 28th used to take a whole
      // month's charge, because the cursor works in whole months from the
      // start of the month containing `depreciationStartDate`. Schedule II
      // wants the charge apportioned from the date of use, and the entry model
      // was already built for it — its own comment says periodStart/periodEnd
      // are stored explicitly so the cron "can produce arbitrary-length
      // periods later (e.g. partial month at depreciation start)".
      //
      // Only the first period is affected; every later month is whole. The
      // shortfall is not redistributed — the asset simply reaches salvage a
      // fraction of a month later, which is the conventional treatment and
      // keeps each month's figure independently checkable.
      const isFirstPeriod = cursor.getTime() === startMonth.getTime();
      let periodStart = cursor;
      if (isFirstPeriod) {
        const inServiceOn = asset.depreciationStartDate!;
        const daysInMonth = endOfMonth(cursor).getDate();
        const dayOfMonth = inServiceOn.getDate();
        if (dayOfMonth > 1) {
          const daysInService = daysInMonth - dayOfMonth + 1;
          amount = amount.times(daysInService).dividedBy(daysInMonth);
          // Report the real period so the timeline shows "12–31 Mar", not "Mar".
          periodStart = new Date(
            inServiceOn.getFullYear(),
            inServiceOn.getMonth(),
            dayOfMonth,
          );
        }
      }

      // Floor at salvage — never depreciate below it.
      const projectedBookValue = currentBook.minus(amount);
      if (projectedBookValue.lessThan(salvage)) {
        amount = currentBook.minus(salvage);
      }

      // Asset already at salvage: write a zero-amount entry so the
      // timeline stays continuous, but bump the skip counter.
      if (amount.lessThanOrEqualTo(0)) {
        amount = toDec(0);
        skippedAtSalvage++;
      }

      const newBook = currentBook.minus(amount);
      const newAccum = accumulated.plus(amount);

      await this.prisma.$transaction([
        this.prisma.depreciationEntry.create({
          data: {
            assetId: asset.id,
            // `periodStart` may be mid-month for a pro-rated first period.
            periodStart,
            periodEnd: endOfMonth(cursor),
            amount,
            accumulatedAfter: newAccum,
            bookValueAfter: newBook,
            method: asset.depreciationMethod!,
            postedById,
            notes: last == null && cursor.getTime() === startMonth.getTime()
              ? 'Initial period entry'
              : null,
          },
        }),
        this.prisma.fixedAsset.update({
          where: { id: asset.id },
          data: { currentValue: newBook },
        }),
      ]);

      currentBook = newBook;
      accumulated = newAccum;
      posted++;
      cursor = startOfNextMonth(cursor);
    }

    return { posted, skippedAtSalvage, skippedAlreadyPosted: 0 };
  }

  /**
   * Pure math, no side effects. Returns Decimal so the caller can keep
   * compounding without float drift.
   */
  private computeMonthlyAmount(args: {
    method: DepreciationMethod;
    currentBookValue: Prisma.Decimal;
    purchaseValue: Prisma.Decimal;
    salvageValue: Prisma.Decimal;
    usefulLifeMonths: number;
    monthsElapsed: number;
  }): Prisma.Decimal {
    switch (args.method) {
      case DepreciationMethod.STRAIGHT_LINE: {
        const depreciable = args.purchaseValue.minus(args.salvageValue);
        // Last period: pay out whatever's left so we end EXACTLY at salvage
        // (avoids decimal drift accumulating across 60 months).
        if (args.monthsElapsed >= args.usefulLifeMonths) {
          return args.currentBookValue.minus(args.salvageValue);
        }
        return depreciable.dividedBy(args.usefulLifeMonths);
      }
      case DepreciationMethod.DECLINING_BALANCE:
      case DepreciationMethod.WRITTEN_DOWN_VALUE: {
        const annualRate = 1 / (args.usefulLifeMonths / 12);
        const monthlyRate = annualRate / 12;
        return args.currentBookValue.times(monthlyRate);
      }
      case DepreciationMethod.DOUBLE_DECLINING: {
        const annualRate = 2 / (args.usefulLifeMonths / 12);
        const monthlyRate = annualRate / 12;
        return args.currentBookValue.times(monthlyRate);
      }
      case DepreciationMethod.NONE:
        return toDec(0);
    }
  }

  private reasonNotDepreciable(asset: {
    depreciationMethod: DepreciationMethod | null;
    purchaseValue: any; usefulLifeMonths: number | null;
    depreciationStartDate: Date | null;
  }): string {
    if (asset.depreciationMethod === DepreciationMethod.NONE) return 'Method set to NONE';
    if (asset.depreciationMethod == null) return 'No depreciation method set';
    if (asset.purchaseValue == null) return 'No purchase value recorded';
    if (asset.usefulLifeMonths == null || asset.usefulLifeMonths < 1) return 'Useful life not set';
    if (asset.depreciationStartDate == null) return 'Depreciation start date not set';
    return 'Eligibility check failed';
  }
}

// ---------------------------------------------------------------------------
// Helpers (kept module-level so they're tree-shakeable + testable in isolation)
// ---------------------------------------------------------------------------

function isDepreciable(asset: {
  depreciationMethod: DepreciationMethod | null;
  purchaseValue: any;
  usefulLifeMonths: number | null;
  depreciationStartDate: Date | null;
}): boolean {
  return (
    asset.depreciationMethod != null &&
    asset.depreciationMethod !== DepreciationMethod.NONE &&
    asset.purchaseValue != null &&
    asset.usefulLifeMonths != null &&
    asset.usefulLifeMonths > 0 &&
    asset.depreciationStartDate != null
  );
}

function startOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function endOfMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999);
}

/**
 * First day of the month AFTER the one `d` falls in.
 *
 * This replaced an `addMonths` helper built on `setMonth(getMonth() + n)`, which
 * OVERFLOWS whenever the source day doesn't exist in the target month:
 * setMonth on 31 Jan rolls forward to 3 Mar, and `startOfMonth` then rounds
 * that to 1 March — silently stepping over February entirely.
 *
 * That mattered because the catch-up resumed from the last entry's `periodEnd`,
 * which is the LAST day of the month (day 31 for Jan/Mar/May/Aug/Oct). Resuming
 * from a 31st therefore skipped the following month, and since the resume point
 * is derived only from the newest entry, the skipped month could never be
 * revisited: an asset lost 5 of its 12 monthly charges every year, understating
 * currentValue and the FY depreciation figure, with the whole shortfall landing
 * as one oversized entry in the final period.
 *
 * Building the date from a literal day of 1 makes the overflow unreachable
 * rather than merely unlikely, so it holds whatever day-of-month is passed in.
 */
function startOfNextMonth(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth() + 1, 1);
}

function monthDiff(a: Date, b: Date): number {
  return (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
}

function monthLabel(d: Date): string {
  return d.toLocaleString('en-US', { month: 'long', year: 'numeric' });
}

function previousMonthAnchor(): Date {
  // "Yesterday's month" — used by the 1st-of-month cron so it closes the
  // month that just ended, not the current one.
  const d = new Date();
  d.setDate(0); // jumps to last day of previous month
  return d;
}

function toDec(v: Prisma.Decimal | number | string | null | undefined): Prisma.Decimal {
  if (v == null) return new Prisma.Decimal(0);
  return v instanceof Prisma.Decimal ? v : new Prisma.Decimal(v);
}

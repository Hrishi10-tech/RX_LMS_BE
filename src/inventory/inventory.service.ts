import { lockItemRows } from './inventory-allocation.service';
import { Injectable, ForbiddenException, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaClient, Prisma, UserRole, ComponentCategory, InventoryEventType, InventoryEventSource, InventoryStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { computeStockStatus } from '../common/utils';
import { findArchivedMatch, findItemNameClash } from './item-name-clash.util';
import { nameSearchWhere, searchTextWhere, normaliseItemName } from './item-name.util';
import { mergeRankedIds, searchTiers, shouldRankByRelevance } from './item-search-rank.util';

/** How deep each relevance tier scans. A search that matches more rows than
 *  this is not a search anyone is reading to the end of, and the cap keeps the
 *  ranking queries bounded on a large catalogue. */
const RELEVANCE_SCAN_CAP = 1000;
import { CreateInventoryDto, UpdateInventoryDto } from './dto';
import { InventoryEventService } from './inventory-event.service';
import { buildDepartmentScope, getAdminDepartmentIds } from '../common/utils/department-scope.util';

@Injectable()
export class InventoryService {
  constructor(
    private prisma: PrismaClient,
    private eventService: InventoryEventService,
  ) {}

  /**
   * Creates a new inventory item.
   */
  async create(currentUser: AuthenticatedUser, createDto: CreateInventoryDto) {
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(createDto.departmentId)) {
      throw new ForbiddenException('Admin can only create inventory in their own departments');
    }

    // Block obvious dupes — same trimmed name in the same department creates
    // exactly the "two 3D Printer Filament PLA 1kg" rows the team saw. Names
    // can still collide across departments (different departments may legit
    // stock their own generic-named consumables).
    // Normalise BEFORE the clash check, so "Antenna" and "Antenna " are caught
    // as the same name rather than stored as two rows that look identical.
    createDto.name = normaliseItemName(createDto.name);
    await this.assertNameUnique(createDto.name, createDto.departmentId);

    // An archived item of this name is offered back first — a 409 the form
    // turns into "Unarchive it instead?", answered with createAnyway when the
    // clerk really means a new part.
    if (!createDto.createAnyway) {
      const archived = await findArchivedMatch(this.prisma, createDto.name, createDto.departmentId);
      if (archived) {
        throw new ConflictException({
          code: 'ARCHIVED_MATCH',
          message: `"${archived.name}" is archived in this department — unarchive it instead of adding a second one?`,
          details: archived,
        });
      }
    }

    const status = computeStockStatus(createDto.stock);

    const { projectIds, createAnyway: _createAnyway, ...rest } = createDto as any;
    // Creating the row and recording its arrival happen together or not at
    // all. Adding an item wrote no event, so an item's history began wherever
    // it was first issued or adjusted — for 45 of 274 live items, nowhere at
    // all. The audit trail is supposed to be the whole story; it cannot start
    // in the middle.
    return this.prisma.$transaction(async (tx) => {
      const item = await tx.inventoryItem.create({
        data: {
          ...rest,
          status,
          // Opening stock counts as lifetime-received, exactly as the
          // spreadsheet importer already records it.
          //
          // This form did not set it, so an item added by hand with 10 in the
          // box started life claiming it had never received anything. The gap
          // stayed hidden while nothing else touched the figure — but a later
          // goods-receipt increments totalReceived, so the row ends up with
          // stock 15 and totalReceived 5, and every lifetime total derived
          // from it is wrong by the opening balance. Same shape as the
          // duplicate-name bug: two creation paths, one of them never taught
          // the rule.
          totalReceived: Number((rest as any).stock ?? 0),
          ...(projectIds && projectIds.length > 0 ? {
            projectLinks: { create: projectIds.map((pid: string) => ({ projectId: pid })) },
          } : {}),
        },
        include: { department: true, projectLinks: { include: { project: true } } },
      });
      await this.eventService.logEvent(tx, {
        inventoryItemId: item.id,
        eventType: InventoryEventType.STOCK_IN,
        quantityChange: Number(item.stock),
        stockAfter: Number(item.stock),
        performedById: currentUser.id,
        source: InventoryEventSource.MANUAL_ADD,
        notes: `Added to the catalogue by hand with ${Number(item.stock)} ${item.unit}.`,
      });
      return item;
    });
  }

  /**
   * Lists inventory items with filters and role-based department scoping.
   */
  async findAll(
    currentUser: AuthenticatedUser,
    filters: {
      departmentId?: string;
      category?: ComponentCategory;
      status?: string;
      search?: string;
      take?: number;
      skip?: number;
      // Column-level filters (server-side equivalents of the old client filters).
      name?: string;
      unit?: string;
      rack?: string;
      container?: string;
      tray?: string;
      projectId?: string;
      // Stock ordering for the "Stock ↑/↓" header toggle, plus recent/oldest
      // for the "Last edited" column.
      orderBy?: string;
      // "Last edited" date range, inclusive of both end days.
      updatedFrom?: string;
      updatedTo?: string;
      // Restrict to a specific id set — drives the "Show recent only" toggle
      // after a bulk upload (the page passes the just-created ids).
      ids?: string[];
      // Custom-column filters: { customColumnId -> value }.
      customFilters?: Record<string, string>;
      // Recycle-bin view: list ONLY soft-deleted items instead of live ones.
      // Reached solely via GET /inventory/deleted, which is role-guarded — the
      // normal list never sets this, so deleted rows can't leak into it.
      deletedOnly?: boolean;
    },
  ) {
    // Dept scope. For global roles this is `{}` (no filter); for ADMIN/USER/etc.
    // it constrains by departmentId. We then OR in `isShared: true` so generic
    // consumables (paper, USB cables, etc.) are visible org-wide.
    let whereCondition: any = this.scopedWhere(currentUser, { deletedOnly: filters.deletedOnly });

    // Explicit filters always narrow on top of the visibility scope.
    if (filters.departmentId) {
        // Unassigned stock rides along with EVERY department filter.
        //
        // An item with no department is the lab's, not nobody's — it belongs to
        // all of them. Narrowing to `departmentId = X` excluded it from X, and
        // since the same is true of every other department, an unassigned item
        // appeared under NO department at all. It existed, it was visible in
        // the unfiltered list, and it vanished the moment anyone picked a
        // department — which is the same "the item is there but I cannot see
        // it" report that the picker's 200-row cap produced, from a different
        // cause.
        //
        // Deliberately an OR rather than dropping the filter: picking a
        // department must still exclude the OTHER departments' stock. It only
        // stops excluding the stock that is common to all of them.
        //
        // Org-wide stock rides along too, and for the same reason.
        //
        // `isShared` means "this belongs to everyone" — consumables, cables,
        // tissues. Narrowing to `departmentId = X` excluded every shared item
        // owned by another department, so an item explicitly marked available
        // to the whole organisation vanished the moment anyone picked a
        // department. In production this hid almost the entire catalogue:
        // 286 of 287 live items belong to one department, so a user anywhere
        // else who filtered saw nothing but the handful of unassigned rows —
        // while the item sat there, correctly flagged global, in the list they
        // had just filtered out of. "I set it as global and they still cannot
        // see it" is exactly this.
        whereCondition = {
          AND: [
            whereCondition,
            { OR: [{ departmentId: filters.departmentId }, { departmentId: null }, { isShared: true }] },
          ],
        };
    }
    if (filters.category) whereCondition.category = filters.category;
    const normStatus = this.normalizeStatusFilter(filters.status);
    if (normStatus) whereCondition.status = normStatus;
    // Word-wise, not phrase-wise — see item-name.util. A name stored with a
    // double space renders identically in HTML, so the user types what they
    // see, the exact match misses, and the item looks like it does not exist.
    if (filters.search) {
      // Same derived column as the picker. Two different notions of "found"
      // between the table and the dropdown is its own bug report.
      const searchWhere = searchTextWhere(filters.search) ?? nameSearchWhere(filters.search);
      if (searchWhere) whereCondition = { AND: [whereCondition, searchWhere] };
    }
    // "Last edited" date range — over lastEditedAt, the hand-edit stamp. Rides
    // in AND because a plain top-level key would be clobbered by any other
    // assignment.
    if (filters.updatedFrom || filters.updatedTo) {
      const range: any = {};
      if (filters.updatedFrom) range.gte = new Date(filters.updatedFrom);
      if (filters.updatedTo) {
        // Inclusive of the whole end day — a bare `new Date('YYYY-MM-DD')` is
        // midnight at the START of it, which silently drops everything edited
        // on the to-date. Same fix the events filter already carries.
        const to = new Date(filters.updatedTo);
        to.setHours(23, 59, 59, 999);
        range.lte = to;
      }
      whereCondition = { AND: [whereCondition, { lastEditedAt: range }] };
    }

    // Relation / multi-value filters can't share top-level keys safely, so AND
    // them in. Mirrors the old client-side narrowing in ComponentManagementPage.
    const extraAnd: any[] = [];
    if (filters.name) extraAnd.push({ name: filters.name });
    if (filters.unit) extraAnd.push({ unit: { equals: filters.unit, mode: 'insensitive' } });
    if (filters.rack) extraAnd.push({ rackAddress: filters.rack });
    if (filters.container) extraAnd.push({ containerName: filters.container });
    if (filters.tray) extraAnd.push({ trayNumber: filters.tray });
    // Filtering by a project lists the items linked to it, and reports that
    // project's share as the stock figure.
    //
    // This deliberately does NOT require allottedQty > 0. It used to, on the
    // reasoning that a share of 0 looks like a data bug — but the effect was
    // far worse: after the project data was migrated in (every link starting at
    // 0, because the source only ever recorded WHICH project an item belongs
    // to), filtering by Gateway returned nothing at all despite 276 items being
    // linked to it. Showing "0 of 183 allotted" is honest; showing an empty
    // table is just wrong.
    //
    // `projectId=unallotted` is the mirror lens — items with stock nobody has
    // reserved — and is handled separately below, because "stock >
    // SUM(children)" cannot be expressed in a Prisma where.
    const unallottedOnly = filters.projectId === 'unallotted';
    if (filters.projectId && !unallottedOnly) {
      extraAnd.push({ projectLinks: { some: { projectId: filters.projectId } } });
    }
    if (filters.ids && filters.ids.length > 0) extraAnd.push({ id: { in: filters.ids } });
    if (filters.customFilters) {
      for (const [columnId, value] of Object.entries(filters.customFilters)) {
        if (value) extraAnd.push({ customValues: { some: { customColumnId: columnId, value } } });
      }
    }
    if (extraAnd.length > 0) whereCondition = { AND: [whereCondition, ...extraAnd] };

    // Every branch above may have re-wrapped whereCondition in a NEW top-level
    // AND, burying the `deletedAt` that scopedWhere placed at the top. Re-assert
    // it last so the soft-delete middleware still sees it and skips its own
    // injection — otherwise adding any filter to the bin view silently empties it.
    if (filters.deletedOnly) whereCondition = { ...whereCondition, deletedAt: { not: null }, uploadUndoneAt: null };
    // The same guard for every query below that wraps whereCondition in a new
    // AND or replaces it with an id list. Without it the search box in the
    // bin found nothing at all: the middleware saw no top-level deletedAt,
    // added `deletedAt: null`, and contradicted the one inside the AND.
    const binGuard = filters.deletedOnly ? { deletedAt: { not: null }, uploadUndoneAt: null } : {};

    const take = Math.min(filters.take || 200, 500);
    const skip = filters.skip || 0;
    const orderBy =
      filters.orderBy === 'stockAsc' ? { stock: 'asc' as const }
      : filters.orderBy === 'stockDesc' ? { stock: 'desc' as const }
      // Most-recently-EDITED first — the order you want when looking for what
      // somebody changed. Items nobody has edited sort last in both
      // directions: they are the absence of an answer, not the oldest one.
      : filters.orderBy === 'recent'
        ? { lastEditedAt: { sort: 'desc' as const, nulls: 'last' as const } }
      : filters.orderBy === 'oldest'
        ? { lastEditedAt: { sort: 'asc' as const, nulls: 'last' as const } }
      // The bin lists what was archived most recently first.
      : filters.deletedOnly ? { deletedAt: 'desc' as const }
      : { name: 'asc' as const };

    // The "unallotted" lens needs a condition Prisma cannot express —
    // stock > SUM(allottedQty) — so narrow the where to the exact set of
    // matching ids first, in SQL.
    //
    // This used to be a .filter() on the page AFTER the database had already
    // paginated, which was wrong twice over: `total` counted every item (274)
    // rather than the ones with unallotted stock (241), so the pager showed
    // phantom pages; and every page came back short (19, 17, 18 rows for a
    // take of 20) as rows were dropped post-hoc. Narrowing the where instead
    // means Prisma's own LIMIT and COUNT operate on the right set, so both are
    // exact by construction.
    //
    // Cost is one extra id-only query over the filtered set. The alternative —
    // excluding fully-allotted ids with notIn — is cheaper today (33 rows) but
    // degenerates to the whole catalogue once Inventory allots most stock,
    // which is precisely the state this feature is meant to reach.
    if (unallottedOnly) {
      const candidates = await this.prisma.inventoryItem.findMany({
        where: whereCondition,
        select: { id: true },
      });
      if (candidates.length === 0) return { items: [], total: 0 };
      const withUnallotted = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT i.id
          FROM "InventoryItem" i
          LEFT JOIN "InventoryItemProject" l ON l."inventoryItemId" = i.id
         WHERE i.id IN (${Prisma.join(candidates.map((c) => c.id))})
         GROUP BY i.id, i.stock
        HAVING (i.stock - COALESCE(SUM(l."allottedQty"), 0)) > 0
      `);
      if (withUnallotted.length === 0) return { items: [], total: 0 };
      whereCondition = { AND: [whereCondition, { id: { in: withUnallotted.map((r) => r.id) } }] };
    }

    // Relevance ranking for a searched table.
    //
    // Without this the table matched the derived `searchText` column — name +
    // CATEGORY + custom-column values — and then sorted alphabetically. Typing
    // "ti" put "1210 Mah Battery", "9V Battery" and "Eraser" on top, because
    // their categories are ELECTRONIC_AC-TI-VE and STA-TI-ONARY_OFFICE, while
    // "Tissue Roll" sat pages away. Every one of those is a genuine match; the
    // ORDER was wrong, and alphabetical buried the obvious answers under the
    // incidental ones.
    //
    // Same tiers the picker uses, from one shared definition, because two
    // notions of "found" between the table and the dropdown is its own bug
    // report. Narrowing to an ordered id set mirrors the unallotted lens
    // below: Prisma's own LIMIT still does the paging, so `total` and every
    // page stay exact.
    //
    // Only when the caller has not asked for a specific sort — overriding a
    // chosen "by stock" with relevance would be the same mistake again.
    //
    // Placed AFTER every narrowing above, deliberately. Ranked ids become the
    // page via `id: { in: ... }`, which replaces `whereCondition` entirely —
    // so ranking before a filter had been applied silently dropped that
    // filter. Searching with the "unallotted" lens on returned fully-allotted
    // items, because the lens narrows `whereCondition` further down.
    //
    // Ranking is also SKIPPED outright when the search matches more rows than
    // the scan cap. Ranking a capped scan is not a slower answer, it is a
    // wrong one: the ids past the cap never enter the list, so `total` reported
    // the cap (1,000) instead of the truth (1,300 in the test that found this)
    // and the pager stopped before rows that plainly matched. Falling back to
    // ordinary paging over the full `where` keeps every match reachable and
    // the count honest. Relevance order is the thing given up, and a search
    // returning a thousand rows is not one anybody is reading in order.
    let rankedIds: string[] | null = null;
    const rankable =
      shouldRankByRelevance(filters.search, filters.orderBy) &&
      (await this.prisma.inventoryItem.count({
        where: { AND: [whereCondition, searchTextWhere(filters.search!) ?? nameSearchWhere(filters.search!) ?? {}], ...binGuard },
      })) <= RELEVANCE_SCAN_CAP;
    if (rankable) {
      const tiers = searchTiers(
        filters.search!,
        searchTextWhere(filters.search!) ?? nameSearchWhere(filters.search!) ?? {},
      );
      const perTier = await Promise.all(
        tiers.map((t) => this.prisma.inventoryItem.findMany({
          where: { AND: [whereCondition, t.where], ...binGuard },
          select: { id: true },
          orderBy: { name: 'asc' },
          take: RELEVANCE_SCAN_CAP,
        })),
      );
      rankedIds = mergeRankedIds(perTier.map((rows) => rows.map((r) => r.id)));
    }


    // When ranking, the page is a slice of the ranked id list and the total is
    // its length — so the pager counts exactly the rows the ranking produced.
    const pageIds = rankedIds ? rankedIds.slice(skip, skip + take) : null;

    const [items, total] = await Promise.all([
      pageIds !== null && pageIds.length === 0
        ? Promise.resolve([] as any[])
        : this.prisma.inventoryItem.findMany({
        where: pageIds ? { id: { in: pageIds }, ...binGuard } : whereCondition,
        // `select` (not `include`): the inventory table + merge-dupes logic
        // read the scalars below. All four lifetime totals ride along because
        // the Download writes them — with only totalReceived selected, every
        // download said Issued / Returned / Disposed were 0, and a restore
        // from such a file would have wiped the real figures.
        //
        // `updatedAt` came back with the "Last Edited" column and stays for
        // callers that want "when did anything last happen". The column itself
        // renders `lastEditedAt` — when a PERSON last changed this — which is
        // the question the inventory desk is actually asking.
        select: {
          id: true,
          name: true,
          category: true,
          departmentId: true,
          stock: true,
          unit: true,
          status: true,
          rackAddress: true,
          containerName: true,
          trayNumber: true,
          isShared: true,
          totalReceived: true,
          totalIssued: true,
          totalReturned: true,
          totalDisposed: true,
          createdAt: true,
          updatedAt: true,
          lastEditedAt: true,
          lastEditedBy: { select: { id: true, name: true } },
          // Only the recycle-bin view reads deletedAt (to show when it went) —
          // keep the normal list lean, matching the note above.
          ...(filters.deletedOnly ? { deletedAt: true } : {}),
          department: { select: { id: true, name: true } },
          // Project rows are small but inventory items can be linked to many
          // projects each — limit the project shape to what the UI displays.
          // allottedQty rides along so the mapping below can report each
          // project's share and derive the unallotted remainder.
          projectLinks: { select: { allottedQty: true, rackAddress: true, containerName: true, trayNumber: true, project: { select: { id: true, name: true } } } },
        },
        // Already narrowed to one page's worth of ids above when ranking, and
        // re-sorted into rank order below — `orderBy` here would undo it.
        ...(pageIds ? {} : { take, skip, orderBy }),
      }),
      rankedIds
        ? Promise.resolve(rankedIds.length)
        : this.prisma.inventoryItem.count({ where: whereCondition }),
    ]);

    // Prisma returns `in` results in its own order, so put them back into the
    // order the ranking decided.
    if (pageIds) {
      const pos = new Map(pageIds.map((id, i) => [id, i]));
      items.sort((a: any, b: any) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
    }

    // Enrich with custom column values
    const itemIds = items.map(i => i.id);
    const customValues = itemIds.length > 0 ? await this.prisma.customColumnValue.findMany({
      where: { inventoryItemId: { in: itemIds } },
      select: { customColumnId: true, inventoryItemId: true, value: true },
    }) : [];

    const valueMap = new Map<string, Record<string, string>>();
    for (const cv of customValues) {
      if (!valueMap.has(cv.inventoryItemId)) valueMap.set(cv.inventoryItemId, {});
      valueMap.get(cv.inventoryItemId)![cv.customColumnId] = cv.value;
    }

    const enrichedItems = items.map(item => {
      const { projectLinks, ...rest } = item as any;
      const links = projectLinks || [];
      const allottedTotal = links.reduce((sum: number, pl: any) => sum + Number(pl.allottedQty ?? 0), 0);
      const fullStock = Number(rest.stock ?? 0);
      const unallotted = Math.max(0, fullStock - allottedTotal);

      // When a specific project is selected, `stock` becomes THAT PROJECT'S
      // share — 10 pens split 2/3/1 read as 2 under Gateway, and as 10 under
      // "All". That is the whole point of the filter, and it means every
      // downstream consumer (the table, the CSV export, the status pip) shows a
      // number that is true for the lens the user chose.
      //
      // `totalStock` is always carried alongside so nothing has to guess what
      // the unfiltered figure was.
      const selectedShare = unallottedOnly
        ? unallotted
        : filters.projectId
          ? Number(links.find((pl: any) => pl.project?.id === filters.projectId)?.allottedQty ?? 0)
          : fullStock;

      // The project filter is a LENS, not just a row filter: under it, every
      // column should describe that project's share rather than the item as a
      // whole. `stock` already worked this way; location and the project tags
      // did not, so a filtered row showed one project's quantity next to the
      // item's own shelf address and a list of every OTHER project too —
      // three columns disagreeing about what the row was about.
      const lens = filters.projectId && !unallottedOnly
        ? links.find((pl: any) => pl.project?.id === filters.projectId)
        : null;

      return {
        ...rest,
        stock: selectedShare,
        totalStock: fullStock,
        allottedTotal,
        unallotted,
        // Under the lens: this project's own location, with no fallback to the
        // item's. An allotment left blank IS blank — reserved stock can have
        // no designated place — and showing the item's address there would
        // claim a location nobody set. Same rule as the Allot Items page, so
        // the two cannot disagree.
        ...(lens
          ? {
              rackAddress: lens.rackAddress,
              containerName: lens.containerName,
              trayNumber: lens.trayNumber,
            }
          : {}),
        // Flatten the join rows into a plain Project[] for easier frontend
        // rendering, each carrying how much of this item it holds. Narrowed to
        // the filtered project when one is selected.
        projects: links
          .filter((pl: any) => !lens || pl.project?.id === filters.projectId)
          .map((pl: any) => (pl.project
            ? {
                ...pl.project,
                allottedQty: Number(pl.allottedQty ?? 0),
                // The project's own location, for the Download's Allotments
                // sheet — so a restore can put reserved stock back where it sat.
                rackAddress: pl.rackAddress ?? null,
                containerName: pl.containerName ?? null,
                trayNumber: pl.trayNumber ?? null,
              }
            : null))
          .filter(Boolean),
        customValues: valueMap.get(item.id) || {},
      };
    });

    return { items: enrichedItems, total };
  }

  /**
   * Base visibility where-clause shared by findAll / findDuplicates /
   * findFilterOptions. Global roles see everything (`{ deletedAt: null }`);
   * scoped roles see their dept(s) OR org-wide shared items.
   */
  private scopedWhere(currentUser: AuthenticatedUser, opts: { deletedOnly?: boolean } = {}): any {
    const deptScope = buildDepartmentScope(currentUser, {
      // FINANCE / ASSOCIATE_FINANCE are org-wide (span all departments), so the
      // inventory list shows them the full catalog — needed for raising a
      // component request against any item, like PROCUREMENT/INVENTORY.
      globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE],
      includeUnassigned: true,
      // Stock, and only stock, inherits UP the department tree: a sub-team
      // uses its parent department's stores. Requests and indents keep the
      // narrow scope — drawing on the parent's shelves is not a reason to see
      // the parent's paperwork.
      includeAncestors: true,
    });
    const isGlobalScope = Object.keys(deptScope).length === 0;
    // `deletedOnly` drives the recycle-bin view: flip the soft-delete filter to
    // "only deleted" instead of "only live". Assigning deletedAt explicitly
    // also suppresses the PrismaService middleware's automatic `deletedAt: null`
    // injection, which would otherwise make the bin permanently empty.
    // Department scoping is IDENTICAL either way — the bin must never widen who
    // can see an item, only change which side of the delete line is listed.
    // Rows an "Undo upload" took back are not archived items (the owner's rule:
    // an undone upload never happened), so the bin leaves them out too.
    const softDelete = opts.deletedOnly ? { deletedAt: { not: null }, uploadUndoneAt: null } : { deletedAt: null };
    // `deletedAt` MUST stay at the TOP level of the returned where, not nested
    // inside AND. The PrismaService soft-delete middleware only checks for a
    // top-level `deletedAt` key before injecting its own `deletedAt: null`; a
    // nested one is invisible to it, so the bin would get `deletedAt: null`
    // AND `deletedAt: { not: null }` and always return zero rows.
    return isGlobalScope
      ? { ...softDelete }
      : { ...softDelete, AND: [{ OR: [deptScope, { isShared: true }] }] };
  }

  /**
   * Map the frontend stock filter values (available/low/out) onto the stored
   * InventoryStatus enum so the page can filter server-side. Also accepts the
   * raw enum (AVAILABLE/LOW_STOCK/OUT_OF_STOCK) for API callers. Unknown values
   * are ignored rather than thrown — a bad filter shouldn't 500 the list.
   */
  private normalizeStatusFilter(status?: string): InventoryStatus | undefined {
    if (!status) return undefined;
    const s = status.trim().toLowerCase();
    if (s === 'available') return InventoryStatus.AVAILABLE;
    if (s === 'low' || s === 'low_stock') return InventoryStatus.LOW_STOCK;
    if (s === 'out' || s === 'out_of_stock') return InventoryStatus.OUT_OF_STOCK;
    const upper = status.trim().toUpperCase();
    if (upper in InventoryStatus) return InventoryStatus[upper as keyof typeof InventoryStatus];
    return undefined;
  }

  /**
   * Server-side duplicate detection. Groups the full (dept-scoped) set by
   * normalised name × department and returns only the groups with >1 row, so
   * the page never has to load the whole inventory into the browser to surface
   * dupes. Normalisation matches the old client logic exactly:
   * lowercase + collapse whitespace + trim (NO punctuation strip — part numbers
   * carry meaning in their slashes/dots).
   */
  async findDuplicates(currentUser: AuthenticatedUser) {
    // TWO passes on purpose. This runs on every inventory page load, and the
    // first version pulled every visible row with the full display projection
    // and a joined department — so the cost scaled with total inventory even
    // though the answer is almost always "no duplicates".
    //
    // Pass 1 reads only the four columns the grouping key needs. Pass 2 hydrates
    // the display shape for the ids that actually collided, which is normally
    // zero rows. Grouping stays in JS because the key is a NORMALISED name
    // (lowercase + collapsed whitespace) and Prisma cannot group by an
    // expression; a raw-SQL version would have to restate the department scope
    // by hand, and a drift there leaks other departments' stock.
    const keyRows = await this.prisma.inventoryItem.findMany({
      where: this.scopedWhere(currentUser),
      select: { id: true, name: true, departmentId: true, isShared: true },
    });
    const norm = (str: string) => (str || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const buckets = new Map<string, { id: string }[]>();
    for (const it of keyRows) {
      // A SHARED item is org-wide — one logical row — so its department is NOT
      // part of its identity: a global (dept-less) shared copy and a dept-scoped
      // shared copy of the same name ARE the same item and must group together
      // (otherwise the pair is invisible to dedup, exactly the 120E/5%/0402 case).
      // Non-shared items stay dept-scoped so two departments' separate stocks of
      // the same-named component are never surfaced as (or collapsed into) dupes.
      const key = it.isShared
        ? `${norm(it.name)}::__SHARED__`
        : `${norm(it.name)}::${it.departmentId || ''}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key)!.push(it);
    }
    const dupeIds = Array.from(buckets.values())
      .filter((b) => b.length > 1)
      .flatMap((b) => b.map((it) => it.id));
    if (dupeIds.length === 0) return { groups: [] };

    // Pass 2: full display shape, duplicates only.
    const full = await this.prisma.inventoryItem.findMany({
      where: { id: { in: dupeIds } },
      select: {
        id: true, name: true, departmentId: true, stock: true, unit: true,
        category: true, isShared: true, totalReceived: true, createdAt: true,
        department: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });
    const byId = new Map(full.map((r) => [r.id, r]));
    const groups = Array.from(buckets.values())
      .filter((b) => b.length > 1)
      .map((b) => b.map((it) => byId.get(it.id)).filter(Boolean));
    return { groups };
  }

  /** Ceiling on the picker list. Narrow rows (~7 scalars), so this is a few
   *  hundred KB at worst, versus the 200-row silent truncation it replaces. */
  private static readonly OPTIONS_LIMIT = 5000;

  /**
   * The COMPLETE scoped item list, for pickers and lookups.
   *
   * Exists because `findAll` is a paginated TABLE read: it caps at
   * `take || 200` and orders by name. Callers that needed "every item I'm
   * allowed to see" — the Request Component picker, the receive-goods matcher,
   * the lab dashboard — were calling it with no params and treating the first
   * 200 alphabetical rows as the whole inventory. Past 200 items, anything late
   * in the alphabet became unselectable and unsearchable (the pages filter
   * client-side over what they were given), which is exactly how a correctly
   * shared item can be invisible to a user — and why RENAMING it made it
   * reappear: a new name moved it inside the first 200.
   *
   * Narrow projection on purpose: a picker renders a name and a stock figure,
   * so shipping the full row (plus its department join) for every item was what
   * made an unpaginated read look expensive in the first place.
   *
   * `truncated` is returned rather than silently clipping, so a caller past the
   * ceiling can say so instead of quietly hiding rows the way findAll did.
   */
  async findOptions(currentUser: AuthenticatedUser, search?: string, take?: number) {
    const where: any = this.scopedWhere(currentUser);
    const term = search?.trim();

    if (term) {
      // RANKED search.
      //
      // Sorting by name put the item actually called "Wire" below "22AWG
      // Silicone Wire - Black", which users read as "search is bad" and then
      // as "the item is not there" — and then create a duplicate.
      //
      // Ranking has to happen BEFORE the limit, which normally means raw SQL.
      // It is not done that way here on purpose: `scopedWhere` is a security
      // boundary (department, ancestors, isShared, soft-delete), and
      // re-expressing it by hand in SQL is how one department's stock leaks
      // into another's picker. Instead each tier is a separate Prisma query
      // reusing that same object, merged in tier order.
      const scoped = (name: any) => ({ AND: [where, name] });
      // Shared with the table's ranking — one definition of "most relevant",
      // because two notions of "found" between the dropdown and the table is
      // its own bug report. See item-search-rank.util.ts.
      const tiers = searchTiers(term, searchTextWhere(term) ?? nameSearchWhere(term) ?? {})
        .map((t) => t.where);
      // One more than asked for, so "is there another page" is answered by the
      // rows themselves instead of a second COUNT(*) over the whole table.
      const limit = Math.min(
        Number.isFinite(take) && (take as number) > 0 ? (take as number) : 50,
        InventoryService.OPTIONS_LIMIT,
      );
      const select = {
        id: true, name: true, unit: true, stock: true, status: true,
        category: true, departmentId: true, isShared: true,
      };
      const results = await Promise.all(
        tiers.map((t) =>
          this.prisma.inventoryItem.findMany({
            where: scoped(t),
            select,
            orderBy: { name: 'asc' },
            take: limit + 1,
          }),
        ),
      );
      const seen = new Set<string>();
      const ranked: any[] = [];
      for (const rows of results) {
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          ranked.push(r);
        }
      }
      const items = ranked.slice(0, limit);
      // No `total`: counting every match meant a second full pass per
      // keystroke. `truncated` is kept so existing callers keep working, and
      // now means "there are more" rather than "there are exactly N more".
      return { items, hasMore: ranked.length > limit, truncated: ranked.length > limit };
    }

    // No search term: the page's initial list. This runs once on mount rather
    // than per keystroke, so the count stays — it is what tells a picker how
    // many rows it is NOT showing.
    // `take` lets a caller ask for a SHORT list.
    //
    // Every page that owns a picker used to pull the whole scoped catalogue on
    // mount — up to 5,000 rows — whether or not anyone opened the picker, just
    // so a dropdown had options and a deep link could be resolved by scanning
    // the array. Now that the box searches server-side, the initial list only
    // has to be long enough to look populated; the search covers the rest.
    // Capped at OPTIONS_LIMIT so a caller cannot ask for more than the ceiling.
    const limit = Number.isFinite(take) && (take as number) > 0
      ? Math.min(take as number, InventoryService.OPTIONS_LIMIT)
      : InventoryService.OPTIONS_LIMIT;
    const [items, total] = await Promise.all([
      this.prisma.inventoryItem.findMany({
        where,
        select: {
          id: true, name: true, unit: true, stock: true, status: true,
          category: true, departmentId: true, isShared: true,
        },
        orderBy: { name: 'asc' },
        take: limit,
      }),
      this.prisma.inventoryItem.count({ where }),
    ]);
    return { items, total, truncated: total > items.length };
  }

  /**
   * Distinct values for the inventory column filters (unit / rack / container /
   * tray / linked projects / custom-column values), scoped to what the caller
   * can see. Lets the table's filter dropdowns stay fully populated even though
   * only one page of rows is loaded at a time.
   */
  async findFilterOptions(currentUser: AuthenticatedUser) {
    const where = this.scopedWhere(currentUser);
    // These are DISTINCT-value lookups, so ask the database for distinct values.
    // Previously every visible inventory row was fetched (with its project
    // links) plus every custom-column value, on every page load, purely to
    // compute a handful of dropdown options — the payload grew with the
    // inventory while the answer stayed the same size.
    const [nameRows, unitRows, rackRows, containerRows, trayRows, projectRows, customValues] =
      await Promise.all([
        this.prisma.inventoryItem.groupBy({ by: ['name'], where }),
        this.prisma.inventoryItem.groupBy({ by: ['unit'], where }),
        this.prisma.inventoryItem.groupBy({ by: ['rackAddress'], where }),
        this.prisma.inventoryItem.groupBy({ by: ['containerName'], where }),
        this.prisma.inventoryItem.groupBy({ by: ['trayNumber'], where }),
        this.prisma.inventoryItemProject.findMany({
          where: { inventoryItem: where },
          select: { project: { select: { id: true, name: true } } },
          distinct: ['projectId'],
        }),
        this.prisma.customColumnValue.groupBy({
          by: ['customColumnId', 'value'],
          where: { inventoryItem: where },
        }),
      ]);
    // Shaped like the old `items` array so the assembly below is unchanged.
    const items = [
      ...unitRows.map((r) => ({ unit: r.unit, rackAddress: null, containerName: null, trayNumber: null, projectLinks: [] as any[] })),
      ...rackRows.map((r) => ({ unit: null, rackAddress: r.rackAddress, containerName: null, trayNumber: null, projectLinks: [] as any[] })),
      ...containerRows.map((r) => ({ unit: null, rackAddress: null, containerName: r.containerName, trayNumber: null, projectLinks: [] as any[] })),
      ...trayRows.map((r) => ({ unit: null, rackAddress: null, containerName: null, trayNumber: r.trayNumber, projectLinks: [] as any[] })),
      ...projectRows.map((r) => ({ unit: null, rackAddress: null, containerName: null, trayNumber: null, projectLinks: [r] })),
    ];

    const distinct = (vals: (string | null)[]) =>
      [...new Set(vals.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));

    const projectMap = new Map<string, string>();
    for (const i of items) {
      for (const pl of i.projectLinks) {
        if (pl.project) projectMap.set(pl.project.id, pl.project.name);
      }
    }

    const customValuesByColumn: Record<string, string[]> = {};
    for (const cv of customValues) {
      if (!cv.value) continue;
      (customValuesByColumn[cv.customColumnId] ??= []);
      if (!customValuesByColumn[cv.customColumnId].includes(cv.value)) {
        customValuesByColumn[cv.customColumnId].push(cv.value);
      }
    }

    return {
      // Item Name has a column filter too (owner, 27 Oct — every column).
      names: distinct(nameRows.map((r) => r.name)),
      units: distinct(items.map((i) => i.unit)),
      racks: distinct(items.map((i) => i.rackAddress)),
      containers: distinct(items.map((i) => i.containerName)),
      trays: distinct(items.map((i) => i.trayNumber)),
      projects: [...projectMap.entries()].map(([id, name]) => ({ id, name })),
      customValues: customValuesByColumn,
    };
  }

  /**
   * Retrieves a single inventory item by ID.
   */
  async findOne(currentUser: AuthenticatedUser, id: string) {
    // Visibility is decided by the LIST's own predicate, not a second one
    // written out by hand here.
    //
    // It used to be hand-rolled — `getAdminDepartmentIds(user) ?? [user.departmentId]`
    // — and it had drifted from what the list shows, in three ways at once. The
    // list ORs in items with no department; this did not, so an unassigned item
    // appeared in the table and then refused to open. The list walks the
    // department tree DOWN for a manager and UP for everyone else; this walked
    // neither, so a manager could not open a sub-team's item and somebody in a
    // sub-team could not open their own parent department's — both rows sitting
    // right there in the table they had just been served.
    //
    // "Shows in the list, 403s when you click it" is the worst shape a
    // permission bug takes: it looks like the app is broken rather than like
    // access is denied, and nothing on screen explains it. One predicate for
    // both means the two cannot disagree again.
    const item = await this.prisma.inventoryItem.findFirst({
      where: { id, ...this.scopedWhere(currentUser) },
      include: {
        department: true,
        requests: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: { createdBy: { select: { name: true, email: true } } }
        }
      },
    });
    if (item) return item;

    // Not visible. Keep the two refusals distinct exactly as before — callers
    // and the UI already handle both — rather than quietly folding a denial
    // into a "not found".
    const exists = await this.prisma.inventoryItem.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Inventory item not found');
    throw new ForbiddenException('Access denied to this inventory item.');
  }

  /**
   * Updates an inventory item (e.g., stock update).
   */
  async update(currentUser: AuthenticatedUser, id: string, updateDto: UpdateInventoryDto) {
    const item = await this.prisma.inventoryItem.findUnique({ where: { id } });
    if (!item) throw new NotFoundException('Inventory item not found');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts && !adminDepts.includes(item.departmentId)) {
      throw new ForbiddenException('Cannot update inventory outside your department');
    }
    // The target too, as bulkUpdate already checks — otherwise an admin could
    // move an item into a department they do not run.
    if (adminDepts && updateDto.departmentId !== undefined && !adminDepts.includes(updateDto.departmentId as any)) {
      throw new ForbiddenException('Cannot move an item into a department outside your scope.');
    }

    const { projectIds, stockReason, ...rest } = updateDto as any;
    // A person is typing here, so stamp who and when. `updatedAt` cannot serve
    // this: it also moves when the workflow issues or returns stock, which is
    // the app doing something rather than somebody changing something.
    const dataToUpdate: any = { ...rest, lastEditedAt: new Date(), lastEditedById: currentUser.id };

    if (updateDto.stock !== undefined) {
      if (updateDto.stock < 0) throw new BadRequestException('Stock cannot be negative');
      dataToUpdate.status = computeStockStatus(updateDto.stock);
    }

    // Re-check name uniqueness if the rename would land on an existing row in
    // the (possibly updated) target department. Skip when neither field changed.
    if (updateDto.name !== undefined || updateDto.departmentId !== undefined) {
      // Renaming normalises too — which is, incidentally, why renaming an item
      // used to "fix" it: the retype removed the stray spacing nobody could see.
      if (updateDto.name !== undefined) updateDto.name = normaliseItemName(updateDto.name);
      const targetName = updateDto.name ?? item.name;
      const targetDeptId = updateDto.departmentId ?? item.departmentId;
      await this.assertNameUnique(targetName, targetDeptId, id);
    }

    const stockChanging =
      updateDto.stock !== undefined && updateDto.stock !== Number(item.stock);
    const why = typeof stockReason === 'string' ? stockReason.trim() : '';
    if (stockChanging && !why) {
      throw new BadRequestException('Say why the stock is changing (e.g. taken by the CEO, damaged, recount) — it is kept in Item History.');
    }

    return this.prisma.$transaction(async (tx) => {
      // Reserved stock can never exceed the count (InventoryItemProject.allottedQty
      // invariant). Adjust Stock already refused a write-off that ate into project
      // reservations; typing a lower number straight into the table did not, and
      // left projects holding parts that were no longer there.
      const links = await tx.inventoryItemProject.findMany({
        where: { inventoryItemId: id },
        select: { projectId: true, allottedQty: true, project: { select: { name: true } } },
      });
      if (stockChanging) {
        const reserved = links.reduce((sum, l) => sum + Number(l.allottedQty), 0);
        if (updateDto.stock! < reserved) {
          throw new BadRequestException(
            `${reserved} of this item is reserved for projects, so the count cannot go below that. ` +
              'Reduce an allotment on the Allot Items page first, so it is recorded which project gave it up.',
          );
        }
      }
      if (stockChanging) {
        // Optimistic-concurrency guard. `item.stock` was read outside this tx;
        // a concurrent issue / return / receive could have moved it since. An
        // absolute overwrite would silently discard that delta (e.g. an issue
        // of 5 vanishes when the admin's "set to 100" lands). Only apply the
        // edit if stock is still exactly what the editor saw — mirrors the
        // "stock changed by another operation — retry" claim used on issue.
        const claim = await tx.inventoryItem.updateMany({
          where: { id, stock: item.stock },
          data: dataToUpdate,
        });
        if (claim.count === 0) {
          throw new BadRequestException(
            'Stock changed by another operation since you opened this item. Reload and re-apply your edit.',
          );
        }
      } else {
        await tx.inventoryItem.update({ where: { id }, data: dataToUpdate });
      }
      const updated = await tx.inventoryItem.findUnique({ where: { id } });

      // Set the project TAGS to `projectIds` (empty array clears all).
      //
      // Only the difference is written. This used to delete every link and
      // recreate the list with nothing reserved, so adding a third project in
      // the table quietly reset the other two projects' reservations to 0 and
      // dropped their locations. A project that still holds a reservation
      // cannot be untagged here — freeing stock is Allot Items' job.
      if (Array.isArray(projectIds)) {
        const wanted = new Set<string>(projectIds);
        const removing = links.filter((l) => !wanted.has(l.projectId));
        const held = removing.filter((l) => Number(l.allottedQty) > 0);
        if (held.length > 0) {
          throw new BadRequestException(
            `${held.map((l) => `${l.project?.name ?? 'A project'} has ${Number(l.allottedQty)} reserved`).join('; ')} — ` +
              'free it on the Allot Items page before removing the project.',
          );
        }
        if (removing.length > 0) {
          await tx.inventoryItemProject.deleteMany({
            where: { inventoryItemId: id, projectId: { in: removing.map((l) => l.projectId) } },
          });
        }
        const have = new Set(links.map((l) => l.projectId));
        const adding = [...wanted].filter((pid) => !have.has(pid));
        if (adding.length > 0) {
          await tx.inventoryItemProject.createMany({
            data: adding.map((pid) => ({ inventoryItemId: id, projectId: pid })),
            skipDuplicates: true,
          });
        }
      }

      // Log stock changes to audit trail
      if (updateDto.stock !== undefined && updateDto.stock !== Number(item.stock)) {
        const diff = updateDto.stock - Number(item.stock);
        await this.eventService.logEvent(tx, {
          inventoryItemId: id,
          eventType: InventoryEventType.ADJUSTMENT,
          quantityChange: diff,
          stockAfter: updateDto.stock,
          performedById: currentUser.id,
          notes: `Manual stock edit: ${item.stock} → ${updateDto.stock} (${diff > 0 ? '+' : ''}${diff}). Reason: ${why}`,
        });
      }

      return updated;
    });
  }

  /**
   * Generic bulk update — apply the same change to N selected items.
   * Allow-list of editable fields keeps this from being a foot-gun.
   * Respects admin-department scoping.
   */
  async bulkUpdate(currentUser: AuthenticatedUser, itemIds: string[], data: Record<string, any>) {
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      throw new BadRequestException('Pass at least one inventory item id.');
    }
    const ALLOWED_FIELDS = ['rackAddress', 'containerName', 'trayNumber', 'category', 'departmentId', 'isShared'];
    const clean: Record<string, any> = {};
    for (const k of Object.keys(data || {})) {
      if (ALLOWED_FIELDS.includes(k)) clean[k] = data[k];
    }
    if (Object.keys(clean).length === 0) {
      throw new BadRequestException(`No editable fields supplied. Allowed: ${ALLOWED_FIELDS.join(', ')}.`);
    }

    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, departmentId: true },
    });
    if (items.length === 0) throw new NotFoundException('No matching inventory items found.');

    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts) {
      // Unassigned (org-wide) items are outside every admin's departments,
      // exactly as the single-item update treats them. `i.departmentId &&`
      // let them through, so an admin could move or re-share org-wide stock.
      const outsiders = items.filter(i => !i.departmentId || !adminDepts.includes(i.departmentId));
      if (outsiders.length > 0) {
        throw new ForbiddenException(`Cannot bulk-update items outside your departments (${outsiders.length} blocked).`);
      }
      // Admin can't reassign items into a dept outside their scope either.
      if (clean.departmentId && !adminDepts.includes(clean.departmentId)) {
        throw new ForbiddenException('Cannot move items into a department outside your scope.');
      }
    }

    // Persist the change + an audit event per item in a single transaction.
    // Previously bulkUpdate skipped audit logging entirely, so changes to
    // departmentId / rackAddress / isShared etc. were invisible to forensics.
    const fieldSummary = Object.entries(clean).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.inventoryItem.updateMany({
        where: { id: { in: items.map(i => i.id) } },
        data: clean,
      });
      for (const i of items) {
        await this.eventService.logEvent(tx, {
          inventoryItemId: i.id,
          eventType: InventoryEventType.ADJUSTMENT,
          quantityChange: 0,
          stockAfter: 0, // not a stock change — eventService doesn't read this back for ADJUSTMENT
          performedById: currentUser.id,
          notes: `Bulk update: ${fieldSummary}`,
        });
      }
      return result.count;
    });
    return { updated, fields: Object.keys(clean) };
  }

  /**
   * Bulk-flip the isShared flag for multiple inventory items at once.
   * Used by the inventory table's "select multiple → Mark Dept-only / Mark Shared" workflow.
   * Respects admin-department scoping: admins can only act on items in their depts.
   */
  async bulkSetShared(currentUser: AuthenticatedUser, itemIds: string[], isShared: boolean) {
    if (!Array.isArray(itemIds) || itemIds.length === 0) {
      throw new BadRequestException('Pass at least one inventory item id.');
    }
    if (typeof isShared !== 'boolean') {
      throw new BadRequestException('isShared must be a boolean.');
    }

    const items = await this.prisma.inventoryItem.findMany({
      where: { id: { in: itemIds } },
      select: { id: true, departmentId: true, name: true },
    });
    if (items.length === 0) throw new NotFoundException('No matching inventory items found.');

    // If the caller is an ADMIN, restrict to items in their adminDepartments.
    const adminDepts = getAdminDepartmentIds(currentUser);
    if (adminDepts) {
      // Org-wide (unassigned) items count as outside — see bulkUpdate.
      const outsiders = items.filter(i => !i.departmentId || !adminDepts.includes(i.departmentId));
      if (outsiders.length > 0) {
        throw new ForbiddenException(`Cannot bulk-update items outside your departments (${outsiders.length} blocked).`);
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.inventoryItem.updateMany({
        where: { id: { in: items.map(i => i.id) } },
        data: { isShared },
      });
      for (const i of items) {
        await this.eventService.logEvent(tx, {
          inventoryItemId: i.id,
          eventType: InventoryEventType.ADJUSTMENT,
          quantityChange: 0,
          stockAfter: 0,
          performedById: currentUser.id,
          notes: `Bulk update: isShared=${isShared}`,
        });
      }
      return result.count;
    });

    return { updated, isShared };
  }

  /**
   * Merge duplicate inventory rows into one canonical row. Sums (or keeps)
   * stock, absorbs the dupes' lifetime flow counters (received/issued/returned/
   * disposed) so the org-wide dashboard rollup stays conserved across the merge,
   * and re-points EVERY child that references the dupes — component requests
   * (incl. active ones), stock events, replenishing indent items, deep-link
   * notifications, project links, custom-column values and BOM lines — onto the
   * canonical, then hard-deletes the emptied source rows.
   * All FK children are carried so the delete never trips a Restrict FK, and
   * no live request/BOM line is ever pushed back to the user as a blocker:
   * consolidating identical rows is a safe re-point, not a data hazard. Used
   * to clean up the duplicate-name groups the uniqueness check now prevents
   * being created in the first place.
   */
  async mergeDuplicates(
    currentUser: AuthenticatedUser,
    canonicalId: string,
    duplicateIds: string[],
    // 'sum' = canonical stock + sum(dupe stocks). Default — correct when each
    // row represents a real, separate batch of stock.
    // 'keep' = canonical stock unchanged; dupes' stock is discarded. Used when
    // the dupes are double-counted phantoms (e.g. the bug where one indent's
    // receive ran through both code paths and double-created InventoryItem
    // rows with identical stock from the same STOCK_IN event).
    stockMode: 'sum' | 'keep' = 'sum',
  ) {
    const GLOBAL: string[] = [UserRole.SUPER_ADMIN, UserRole.INVENTORY, UserRole.PROCUREMENT];
    const isGlobal = GLOBAL.includes(currentUser.role);

    if (!duplicateIds || duplicateIds.length === 0) {
      throw new BadRequestException('At least one duplicate row is required.');
    }
    if (duplicateIds.includes(canonicalId)) {
      throw new BadRequestException('Canonical row cannot also be in the duplicate list.');
    }

    const all = await this.prisma.inventoryItem.findMany({
      where: { id: { in: [canonicalId, ...duplicateIds] }, deletedAt: null },
      select: { id: true, name: true, departmentId: true, stock: true, unit: true, totalReceived: true, totalIssued: true, totalReturned: true, totalDisposed: true, isShared: true, rackAddress: true, containerName: true, trayNumber: true },
    });
    const canonical = all.find(i => i.id === canonicalId);
    if (!canonical) throw new NotFoundException('Canonical item not found');
    const dupes = all.filter(i => duplicateIds.includes(i.id));
    if (dupes.length !== duplicateIds.length) {
      throw new NotFoundException('One or more duplicate items not found');
    }

    // Department scope — admin/manager can only merge within their dept.
    if (!isGlobal) {
      const allowed = getAdminDepartmentIds(currentUser) ?? [currentUser.departmentId];
      const denied = all.find(i => i.departmentId && !allowed.includes(i.departmentId));
      if (denied) throw new ForbiddenException('You can only merge inventory in your own departments.');
    }

    // Safety guard — only allow merging rows that share the same (case-insensitive
    // trimmed) name. Stops a misclick from collapsing two genuinely different
    // items into one.
    const norm = (s: string) => (s || '').trim().toLowerCase();
    const nameBad = dupes.find(d => norm(d.name) !== norm(canonical.name));
    if (nameBad) {
      throw new BadRequestException(`"${nameBad.name}" doesn't match the canonical row's name. Refusing to merge.`);
    }
    // Department guard — mirrors findDuplicates' bucket identity. A SHARED item
    // is org-wide (one logical row), so shared copies merge across departments,
    // including a dept-less global row folding into a dept-scoped one (the
    // 120E/5%/0402 case). Non-shared rows must share a department: collapsing two
    // departments' separate private stocks would silently transfer ownership.
    // A mixed set (some shared, some not) is a reclassify, not a merge — reject it.
    const allShared = canonical.isShared && dupes.every(d => d.isShared);
    const sameDept = dupes.every(d => (d.departmentId ?? '') === (canonical.departmentId ?? ''));
    if (!allShared && !sameDept) {
      throw new BadRequestException(
        'Refusing to merge across departments unless every row is shared. Keep them in the same department, or mark all rows shared first.',
      );
    }
    // Also bail if units differ — summing "5 ROLL" + "1 PCS" is nonsense.
    const unitBad = dupes.find(d => (d.unit || '').toUpperCase() !== (canonical.unit || '').toUpperCase());
    if (unitBad) {
      throw new BadRequestException(`Unit mismatch: canonical is in ${canonical.unit}, "${unitBad.name}" is in ${unitBad.unit}. Normalise units before merging.`);
    }

    // NOTE: we deliberately do NOT block on active (PENDING/APPROVED/IN_USE)
    // component requests. A merge consolidates rows that are the SAME physical
    // component (same name+dept+unit, enforced above) — unlike a delete, the
    // item doesn't disappear, it just gets one canonical id. A live request
    // therefore follows its item onto the canonical row (re-pointed in-tx
    // below), which is the correct outcome, not an error to bounce back at the
    // user. Stock is unaffected by the re-point: no derived quantity is
    // computed from a request's inventoryItemId (issue/return already adjusted
    // on-hand when they happened), so summing canonical + dupe on-hand stays
    // exact. A DELETE still blocks on active requests (see inventory-bulk) —
    // there the item genuinely goes away and the request would dangle.

    const sumDupe = (pick: (d: (typeof dupes)[number]) => unknown) =>
      dupes.reduce((s, d) => s + Number(pick(d) || 0), 0);
    const stockSum = sumDupe(d => d.stock);
    const stockAdded = stockMode === 'keep' ? 0 : stockSum;
    // Lifetime flow counters (received/issued/returned/disposed) are summed
    // org-wide for the dashboard rollup. Tombstoning the dupes removes them from
    // that _sum, so the canonical must ABSORB their lifetime history or the
    // global totals silently shrink by the dupes' historical flow. 'sum' mode =
    // real separate batches → carry all four (note: totalReceived carries the
    // dupes' *lifetime received*, not their current on-hand, which is why it
    // uses totalReceived, not stockAdded). 'keep' mode = double-counted phantoms
    // from one physical receive → carry nothing (re-adding would re-introduce
    // the double count).
    const isPhantom = stockMode === 'keep';
    const recvSum = isPhantom ? 0 : sumDupe(d => d.totalReceived);
    const issuedSum = isPhantom ? 0 : sumDupe(d => d.totalIssued);
    const returnedSum = isPhantom ? 0 : sumDupe(d => d.totalReturned);
    const disposedSum = isPhantom ? 0 : sumDupe(d => d.totalDisposed);

    // Physical-location carry-over. A dupe may hold the real shelf address while
    // the canonical row was created blank (or vice-versa). Fill ONLY the
    // canonical's empty location fields from the first dupe that has a value —
    // never overwrite a location the canonical already has, since that's the row
    // we're keeping and its address is authoritative. Undefined = "leave as-is"
    // in the Prisma update below.
    const firstDupeWith = (pick: (d: (typeof dupes)[number]) => string | null | undefined) =>
      dupes.map(pick).find(v => (v || '').trim() !== '') || undefined;
    const locationFill: { rackAddress?: string; containerName?: string; trayNumber?: string } = {};
    if (!(canonical.rackAddress || '').trim()) locationFill.rackAddress = firstDupeWith(d => d.rackAddress);
    if (!(canonical.containerName || '').trim()) locationFill.containerName = firstDupeWith(d => d.containerName);
    if (!(canonical.trayNumber || '').trim()) locationFill.trayNumber = firstDupeWith(d => d.trayNumber);

    // Visibility must never SHRINK on merge: if any row in the group was shared
    // org-wide, the surviving canonical stays shared. OR the flag so folding a
    // shared dupe into a dept-private canonical doesn't silently hide stock that
    // other departments could previously see (isShared is OR'd into org-wide
    // visibility at line ~183).
    const mergedIsShared = canonical.isShared || dupes.some(d => d.isShared);

    return this.prisma.$transaction(async (tx) => {
      // The stock figures above were read before this transaction. An issue
      // landing in between was undone by the merge's sum. Lock the rows and
      // refuse if any moved, so the person merging sees the new numbers.
      await lockItemRows(tx, [canonicalId, ...duplicateIds]);
      const fresh = await tx.inventoryItem.findMany({
        where: { id: { in: [canonicalId, ...duplicateIds] } },
        select: { id: true, stock: true },
      });
      const before = new Map(all.map((r) => [r.id, Number(r.stock)]));
      if (fresh.some((r) => Number(r.stock) !== before.get(r.id))) {
        throw new BadRequestException('Stock on one of these items changed while you were merging — reopen the merge to see the current numbers.');
      }
      // Re-point history rows. ComponentRequest / InventoryEvent / IndentItem
      // all reference inventoryItemId — point them at the canonical so the
      // audit trail survives the delete.
      await tx.componentRequest.updateMany({
        where: { inventoryItemId: { in: duplicateIds } },
        data: { inventoryItemId: canonicalId },
      });
      await tx.inventoryEvent.updateMany({
        where: { inventoryItemId: { in: duplicateIds } },
        data: { inventoryItemId: canonicalId },
      });
      await tx.indentItem.updateMany({
        where: { inventoryItemId: { in: duplicateIds } },
        data: { inventoryItemId: canonicalId },
      });
      // Re-point notifications that deep-link to a now-merged item. Without
      // this, the "Indent received — click to request" CTA opens `/user?
      // requestItem=<deleted-id>` and shows the "no longer in stock" toast
      // — exactly the broken UX we hit on the IND-001 cleanup. Only the
      // INVENTORY_ITEM_AVAILABLE type uses inventory ids in relatedEntityId,
      // so the filter keeps us from accidentally rewriting unrelated rows.
      await tx.notification.updateMany({
        where: {
          relatedEntityType: 'INVENTORY_ITEM_AVAILABLE',
          relatedEntityId: { in: duplicateIds },
        },
        data: { relatedEntityId: canonicalId },
      });
      // BomListItem carries @@unique([bomListId, inventoryItemId]) AND an
      // onDelete: Restrict FK. So we can't blind-updateMany onto the canonical
      // (a BOM listing both the canonical and a dupe would collide on the
      // unique key), and leaving any dupe line behind would make the
      // hard-delete below throw a foreign-key error — the silent crash this
      // merge used to be one active-request away from. Merge per-BOM instead:
      // the canonical keeps ONE line whose qty is the sum, mirroring the
      // add-items "same item twice bumps qty" upsert. The first unmatched dupe
      // line per BOM is re-pointed to become the survivor; any further dupe
      // lines on that same BOM fold their qty in and are dropped.
      const dupeBomLines = await tx.bomListItem.findMany({
        where: { inventoryItemId: { in: duplicateIds } },
        select: { id: true, bomListId: true, qty: true },
      });
      if (dupeBomLines.length > 0) {
        const canonicalBomLines = await tx.bomListItem.findMany({
          where: { inventoryItemId: canonicalId },
          select: { id: true, bomListId: true },
        });
        // bomListId -> surviving canonical-side line id for that BOM.
        const survivor = new Map<string, string>();
        for (const c of canonicalBomLines) survivor.set(c.bomListId, c.id);
        const bomLinesToDelete: string[] = [];
        for (const d of dupeBomLines) {
          const keepId = survivor.get(d.bomListId);
          if (keepId) {
            await tx.bomListItem.update({ where: { id: keepId }, data: { qty: { increment: d.qty } } });
            bomLinesToDelete.push(d.id);
          } else {
            await tx.bomListItem.update({ where: { id: d.id }, data: { inventoryItemId: canonicalId } });
            survivor.set(d.bomListId, d.id);
          }
        }
        if (bomLinesToDelete.length > 0) {
          await tx.bomListItem.deleteMany({ where: { id: { in: bomLinesToDelete } } });
        }
      }
      // Project links: every project on a dupe ends up on canonical. In 'sum'
      // mode the dupes' stock joins canonical's, so their RESERVATIONS come
      // with it — they used to arrive as plain tags with nothing reserved, and
      // a project the canonical row already had simply lost the dupe's share.
      // In 'keep' mode the dupes' stock is discarded, so only the tags move.
      // A location the canonical link lacks is taken from the dupe.
      const dupeLinks = await tx.inventoryItemProject.findMany({
        where: { inventoryItemId: { in: duplicateIds } },
        select: { projectId: true, allottedQty: true, rackAddress: true, containerName: true, trayNumber: true },
      });
      const carried = new Map<string, { qty: number; rackAddress: string | null; containerName: string | null; trayNumber: string | null }>();
      for (const l of dupeLinks) {
        const c = carried.get(l.projectId) ?? { qty: 0, rackAddress: null, containerName: null, trayNumber: null };
        if (stockMode === 'sum') c.qty = Math.round((c.qty + Number(l.allottedQty ?? 0)) * 100) / 100;
        c.rackAddress ??= l.rackAddress; c.containerName ??= l.containerName; c.trayNumber ??= l.trayNumber;
        carried.set(l.projectId, c);
      }
      await tx.inventoryItemProject.deleteMany({ where: { inventoryItemId: { in: duplicateIds } } });
      for (const [projectId, c] of carried) {
        const existing = await tx.inventoryItemProject.findUnique({
          where: { inventoryItemId_projectId: { inventoryItemId: canonicalId, projectId } },
        });
        if (existing) {
          await tx.inventoryItemProject.update({
            where: { inventoryItemId_projectId: { inventoryItemId: canonicalId, projectId } },
            data: {
              allottedQty: { increment: c.qty },
              rackAddress: existing.rackAddress ?? c.rackAddress,
              containerName: existing.containerName ?? c.containerName,
              trayNumber: existing.trayNumber ?? c.trayNumber,
            },
          });
        } else {
          await tx.inventoryItemProject.create({
            data: { inventoryItemId: canonicalId, projectId, allottedQty: c.qty, rackAddress: c.rackAddress, containerName: c.containerName, trayNumber: c.trayNumber },
          });
        }
      }

      // Custom column values — same idea: carry over what's not set, then drop.
      // CustomColumnValue has no updatedAt of its own, so "most recent" is
      // resolved via the parent inventoryItem's updatedAt (desc). Combined with
      // the first-wins guard below, the value from the most-recently-touched
      // duplicate wins per column — deterministic instead of relying on the
      // DB's arbitrary row order (previously last-wins over an unordered scan).
      const dupeValues = await tx.customColumnValue.findMany({
        where: { inventoryItemId: { in: duplicateIds } },
        select: { customColumnId: true, value: true, inventoryItemId: true },
        orderBy: { inventoryItem: { updatedAt: 'desc' } },
      });
      const existingCanonicalValues = await tx.customColumnValue.findMany({
        where: { inventoryItemId: canonicalId },
        select: { customColumnId: true },
      });
      const existingSet = new Set(existingCanonicalValues.map(v => v.customColumnId));
      // First-wins: canonical never gets overwritten (existingSet guard), and
      // among dupes the first one seen — i.e. the most-recently-updated item —
      // keeps the column.
      const carry: Record<string, string> = {};
      for (const v of dupeValues) {
        if (!existingSet.has(v.customColumnId) && !(v.customColumnId in carry)) {
          carry[v.customColumnId] = v.value;
        }
      }
      for (const [columnId, value] of Object.entries(carry)) {
        await tx.customColumnValue.create({
          data: { inventoryItemId: canonicalId, customColumnId: columnId, value },
        });
      }
      await tx.customColumnValue.deleteMany({ where: { inventoryItemId: { in: duplicateIds } } });

      // Sum stock + log the audit event on the canonical so the timeline shows
      // the merge as an explicit adjustment, not a mystery jump. Use an atomic
      // `increment` (not an absolute `newStock` write): `canonical.stock` was
      // read outside this tx, so a concurrent issue/return on the canonical
      // between the read and here would be silently clobbered by an absolute
      // set. Incrementing by the duplicates' contribution preserves that delta.
      // Status/stockAfter are then computed from the real post-increment value.
      let updated = await tx.inventoryItem.update({
        where: { id: canonicalId },
        data: {
          stock: { increment: stockAdded },
          totalReceived: { increment: recvSum },
          totalIssued: { increment: issuedSum },
          totalReturned: { increment: returnedSum },
          totalDisposed: { increment: disposedSum },
          isShared: mergedIsShared,
          ...locationFill,
        },
      });
      const finalStock = Number(updated.stock);
      const finalStatus = computeStockStatus(finalStock);
      if (updated.status !== finalStatus) {
        updated = await tx.inventoryItem.update({
          where: { id: canonicalId },
          data: { status: finalStatus },
        });
      }
      if (stockAdded > 0) {
        await this.eventService.logEvent(tx, {
          inventoryItemId: canonicalId,
          eventType: InventoryEventType.ADJUSTMENT,
          quantityChange: stockAdded,
          stockAfter: finalStock,
          performedById: currentUser.id,
          source: InventoryEventSource.MERGE,
          notes: `Merged ${dupes.length} duplicate row(s) into this item: ${dupes.map(d => `${d.name} (+${d.stock} ${d.unit})`).join('; ')}`,
        });
      } else if (stockMode === 'keep' && stockSum > 0) {
        // Audit trail still gets a marker so the discard is explicit, not silent.
        await this.eventService.logEvent(tx, {
          inventoryItemId: canonicalId,
          eventType: InventoryEventType.ADJUSTMENT,
          quantityChange: 0,
          stockAfter: finalStock,
          performedById: currentUser.id,
          source: InventoryEventSource.MERGE,
          notes: `Merged ${dupes.length} duplicate row(s) — discarded ${stockSum} ${canonical.unit} of stock from the duplicates (flagged as double-counted phantoms).`,
        });
      }

      // Hard-delete the duplicate rows — they're empty shells now.
      await tx.inventoryItem.deleteMany({ where: { id: { in: duplicateIds } } });

      return { mergedCount: dupes.length, stockAdded, stockDiscarded: stockMode === 'keep' ? stockSum : 0, canonical: updated };
    });
  }

  /**
   * Reject "same name, same department" collisions. Compares names case- and
   * whitespace-insensitively (db-side collation isn't reliable across providers),
   * and ignores soft-deleted rows. `excludeId` lets `update` skip itself.
   */
  private async assertNameUnique(name: string, departmentId: string | null | undefined, excludeId?: string) {
    // The rule lives in item-name-clash.util so the spreadsheet importer applies
    // exactly the same one — it used to have no check at all.
    const clash = await findItemNameClash(this.prisma, name, departmentId, excludeId);
    if (clash) {
      throw new BadRequestException(
        `An item named "${clash.name}" already exists in this department (${clash.category.replace(/_/g, ' ')}, stock ${clash.stock} ${clash.unit}). Top up the existing row or pick a more specific name (brand, spec, part number).`,
      );
    }
  }
}

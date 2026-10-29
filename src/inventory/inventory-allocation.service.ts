import { Injectable, BadRequestException, NotFoundException, ForbiddenException, ConflictException } from '@nestjs/common';
import { PrismaClient, Prisma, UserRole, RequestStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { buildDepartmentScope } from '../common/utils/department-scope.util';
import { searchTextWhere, nameSearchWhere, normaliseSearchText } from './item-name.util';
import { buildAllottedLinkWhere, AllotLocationFilters, LOCATION_FIELDS, BLANK_LOCATION } from './allotment-where.util';

/**
 * Per-project stock allotment — the Allot Items page, and the reservation rules
 * every issue path has to respect.
 *
 * The model in one line: `InventoryItem.stock` is the truth, and
 * `InventoryItemProject.allottedQty` rows are a breakdown of it.
 *
 *     10 pens = Gateway 2 + Watch 3 + Ultra 1 + 4 unallotted
 *
 * The unallotted pool is DERIVED (`stock - SUM(allottedQty)`), never stored.
 * Two independently-updated counters would eventually disagree and there would
 * be no way to tell which was right; with one stored total and a breakdown, a
 * mismatch is impossible by construction.
 *
 * Reservations are BINDING: stock allotted to Gateway cannot be issued against
 * a Watch request. That is a real behavioural change for the inventory desk —
 * an issue that used to succeed can now be refused — so every refusal here says
 * which bucket was short and how much it holds, rather than a bare "not enough
 * stock" that would send the clerk hunting.
 */
@Injectable()
export class InventoryAllocationService {
  constructor(private prisma: PrismaClient) {}

  /** Decimal → number, once, so the arithmetic below reads normally. */
  private num(d: Prisma.Decimal | number | null | undefined): number {
    return d == null ? 0 : round2(Number(d));
  }

  /**
   * Who may re-allot stock. INVENTORY owns the stores, and SUPER_ADMIN/ADMIN
   * oversee it. Deliberately NOT the requesting roles: allotment decides who
   * gets scarce parts, so it stays with the people who hold them.
   */
  private assertMayAllot(currentUser: AuthenticatedUser) {
    const allowed: UserRole[] = [UserRole.INVENTORY, UserRole.SUPER_ADMIN, UserRole.ADMIN];
    if (!allowed.includes(currentUser.role)) {
      throw new ForbiddenException('Only Inventory or an Admin can allot stock to projects.');
    }
  }

  /** Department scope, matching the inventory list exactly. */
  private scope(currentUser: AuthenticatedUser) {
    return buildDepartmentScope(currentUser, {
      globalRoles: [UserRole.PROCUREMENT, UserRole.INVENTORY, UserRole.LAB, UserRole.FINANCE, UserRole.ASSOCIATE_FINANCE],
      includeUnassigned: true,
      // Same stock-visibility rule as the inventory list — the two must agree
      // about which items exist, or an item is allottable and unlistable.
      includeAncestors: true,
    });
  }

  /**
   * The same visibility predicate the inventory list uses: your departments,
   * OR any item flagged shared. Kept identical on purpose — an item you can see
   * on one screen and not another is a bug report waiting to happen, in
   * whichever direction it errs.
   */
  private visibleWhere(currentUser: AuthenticatedUser) {
    const deptScope = this.scope(currentUser);
    const isGlobalScope = Object.keys(deptScope).length === 0;
    return isGlobalScope
      ? { deletedAt: null }
      : { deletedAt: null, AND: [{ OR: [deptScope, { isShared: true }] }] };
  }

  /**
   * The same visibility predicate, expressed as SQL for the unallotted tab.
   *
   * That tab has to filter on `stock > SUM(allottedQty)`, which Prisma cannot
   * say, so it runs raw SQL. It used to bridge the gap by SELECTing every
   * visible item id and pasting them into an `IN (...)` list — correct, but it
   * moved the whole catalogue through the app to render 25 rows (measured:
   * 60,241 ids, 39 ms, on every keystroke in the search box). The scope is
   * really just a handful of department ids, so send those instead and let
   * Postgres do the filtering where the rows already are.
   *
   * Derived from `scope()` rather than rebuilt from the role rules, so the two
   * cannot drift: this only reads the shape buildDepartmentScope emits. If it
   * ever emits a shape this does not recognise, `kind: 'unknown'` sends the
   * caller back to the id-list path rather than guessing at a security
   * predicate — wrong here means showing someone another department's stock.
   */
  private visibleDeptFilter(
    currentUser: AuthenticatedUser,
  ): { kind: 'global' } | { kind: 'scoped'; ids: string[]; allowNull: boolean } | { kind: 'unknown' } {
    const deptScope = this.scope(currentUser);
    if (Object.keys(deptScope).length === 0) return { kind: 'global' };
    const acc = { ids: new Set<string>(), allowNull: false };
    if (!this.collectDeptScope(deptScope, acc)) return { kind: 'unknown' };
    return { kind: 'scoped', ids: [...acc.ids], allowNull: acc.allowNull };
  }

  /**
   * Walks the `departmentId` constraints out of a scope object, returning false
   * the moment it meets anything other than a plain OR of departmentId
   * conditions. False is the safe answer — it means "I could not prove what
   * this allows", not "it allows nothing".
   */
  private collectDeptScope(node: any, acc: { ids: Set<string>; allowNull: boolean }): boolean {
    if (!node || typeof node !== 'object') return false;
    const keys = Object.keys(node);
    if (keys.length !== 1) return false;
    if (keys[0] === 'OR') {
      return Array.isArray(node.OR) && node.OR.every((n: any) => this.collectDeptScope(n, acc));
    }
    if (keys[0] !== 'departmentId') return false;
    const v = node.departmentId;
    if (v === null) { acc.allowNull = true; return true; }
    if (typeof v === 'string') { acc.ids.add(v); return true; }
    if (v && typeof v === 'object' && Array.isArray(v.in) && Object.keys(v).length === 1) {
      for (const id of v.in) {
        if (typeof id !== 'string') return false;
        acc.ids.add(id);
      }
      return true;
    }
    return false;
  }

  /**
   * Refuse an item the caller cannot see, before revealing or changing
   * anything about it.
   *
   * These endpoints shipped without this. The role gate alone was not enough:
   * an ADMIN of one department could read another department's stock levels
   * through the breakdown endpoint and rewrite its reservations through
   * setAllotment, while GET /inventory/:id correctly answered 403 for the very
   * same item. Being addressable by id is not authorisation.
   *
   * Checked with the list's own predicate rather than a hand-rolled one, so the
   * two cannot drift apart.
   */
  private async assertCanSeeItem(currentUser: AuthenticatedUser, itemId: string) {
    const visible = await this.prisma.inventoryItem.findFirst({
      where: { id: itemId, ...this.visibleWhere(currentUser) },
      select: { id: true },
    });
    // Deliberately the same message whether the item is out of scope or does
    // not exist. Distinguishing them turns this endpoint into an oracle for
    // "which item ids exist in departments I cannot see".
    if (!visible) throw new NotFoundException('Inventory item not found');
  }

  /**
   * One item's full picture: total stock, each project's allotment, and what is
   * left unallotted.
   */
  async breakdown(currentUser: AuthenticatedUser, itemId: string) {
    await this.assertCanSeeItem(currentUser, itemId);
    const item = await this.prisma.inventoryItem.findFirst({
      where: { id: itemId, deletedAt: null },
      select: {
        id: true, name: true, unit: true, stock: true, departmentId: true,
        rackAddress: true, containerName: true, trayNumber: true,
        projectLinks: {
          select: {
            projectId: true, allottedQty: true,
            rackAddress: true, containerName: true, trayNumber: true,
            project: { select: { id: true, name: true, isActive: true } },
          },
        },
      },
    });
    if (!item) throw new NotFoundException('Inventory item not found');

    const rows = item.projectLinks
      .map((l) => ({
        projectId: l.projectId,
        projectName: l.project?.name ?? '(deleted project)',
        projectIsActive: l.project?.isActive ?? false,
        allottedQty: this.num(l.allottedQty),
        // An allotment's location is its OWN, with no fallback to the item's.
        // Blank means blank: stock reserved for a project can genuinely have
        // no designated place, and silently showing the item's address there
        // would assert something nobody chose. The item's address is still
        // offered in the editor as a placeholder suggestion, which is where a
        // suggestion belongs — a hint you can accept or ignore, rather than a
        // value that appears as though it were set.
        rackAddress: l.rackAddress,
        containerName: l.containerName,
        trayNumber: l.trayNumber,
      }))
      .sort((a, b) => a.projectName.localeCompare(b.projectName));

    // Who is already waiting on this item, and for which project.
    //
    // When a short-stocked request is issued, the part it could not cover
    // becomes an indent. That stock eventually arrives and is added here as
    // plain untagged stock — correct, because receiving goods and reserving
    // them are different decisions — but the clerk doing the allotting has no
    // way to know the new 40 were bought for Phone at cibi's request. They
    // either guess or the stock sits unreserved until someone else takes it.
    // So the demand is surfaced next to the allotment it should inform.
    const waiting = await this.prisma.componentRequest.findMany({
      where: {
        inventoryItemId: itemId,
        deletedAt: null,
        qtyShortfall: { gt: 0 },
        status: { in: [RequestStatus.YET_TO_ISSUE, RequestStatus.IN_USE, RequestStatus.APPROVED] },
      },
      select: {
        serialNo: true, qtyShortfall: true,
        project: { select: { id: true, name: true } },
        createdBy: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    // Grouped by project, because that is the decision being made: how much
    // of what just arrived should carry each project's name.
    const demandByProject = new Map<string, { projectId: string | null; projectName: string; qty: number; requesters: string[]; serials: string[] }>();
    for (const w of waiting) {
      const key = w.project?.id ?? '';
      const entry = demandByProject.get(key) ?? {
        projectId: w.project?.id ?? null,
        projectName: w.project?.name ?? 'No project',
        qty: 0, requesters: [], serials: [],
      };
      entry.qty += this.num(w.qtyShortfall);
      const who = w.createdBy?.name;
      if (who && !entry.requesters.includes(who)) entry.requesters.push(who);
      entry.serials.push(w.serialNo);
      demandByProject.set(key, entry);
    }

    const stock = this.num(item.stock);
    const allotted = rows.reduce((s, r) => s + r.allottedQty, 0);
    return {
      itemId: item.id,
      name: item.name,
      unit: item.unit,
      stock,
      // The item's own location — what an allotment falls back to when it has
      // no override. Sent so the editor can show it as the placeholder rather
      // than an empty box that looks like missing data.
      rackAddress: item.rackAddress,
      containerName: item.containerName,
      trayNumber: item.trayNumber,
      allottedTotal: allotted,
      // Clamped at 0: if a manual DB edit ever over-allots, the page should
      // show "0 unallotted" rather than a negative number that reads like a
      // bug in the arithmetic. The verify query below is what surfaces the
      // real problem.
      unallotted: Math.max(0, stock - allotted),
      projects: rows,
      // Only projects with outstanding demand, biggest first — a short list
      // of suggestions, not a second table to read.
      awaiting: [...demandByProject.values()]
        .filter((d) => d.qty > 0)
        .sort((a, b) => b.qty - a.qty),
    };
  }

  /**
   * Quantity bands for the numeric column filters.
   *
   * Bands rather than a list of every distinct number: 274 items produce
   * hundreds of distinct quantities, which makes a dropdown that is technically
   * a filter and practically a wall. The rest of the app already filters its
   * numeric stock column by meaning (Available / Low / Out) rather than value,
   * so this follows the same idea.
   */
  private qtyBandRange(band?: string): { min?: number; max?: number } {
    switch (band) {
      case '1-10':   return { min: 1, max: 10 };
      case '11-100': return { min: 11, max: 100 };
      case '100+':   return { min: 101 };
      default:       return {};
    }
  }

  static readonly QTY_BANDS = [
    { value: '1-10', label: '1 – 10' },
    { value: '11-100', label: '11 – 100' },
    { value: '100+', label: 'More than 100' },
  ];

  /**
   * Dropdown contents for the Allot Items column filters: the item names the
   * caller can actually see, and the active projects.
   *
   * Scoped with the same predicate as the list, so the filter can never offer a
   * value that would return nothing — or worse, hint at an item in a department
   * this person cannot see.
   */
  async filterOptions(currentUser: AuthenticatedUser, tab: 'allotted' | 'unallotted' = 'allotted') {
    const visible = this.visibleWhere(currentUser);
    // The ITEM list has to match the TAB you are looking at. It used to be
    // every visible item name, which offered names that appear nowhere in the
    // table — pick one on the Allotted tab and you get an empty result, because
    // that item has no allotment. A filter that can only ever return nothing is
    // worse than no filter.
    const itemWhere: Prisma.InventoryItemWhereInput =
      tab === 'allotted'
        ? { ...visible, projectLinks: { some: { allottedQty: { gt: 0 } } } }
        : visible;

    // Rack / Container / Tray: distinct values of the allotments' OWN location
    // columns, over exactly the rows the Allotted tab can list for this caller
    // (same where-builder, same visibility scope). Those columns only appear on
    // the Allotted tab, so the Unallotted tab gets none.
    const linkWhere = buildAllottedLinkWhere({ itemWhere: visible });
    const locationValues = async (field: (typeof LOCATION_FIELDS)[keyof typeof LOCATION_FIELDS]) => {
      if (tab !== 'allotted') return [] as string[];
      const groups = (await (this.prisma.inventoryItemProject as any).groupBy({ by: [field], where: linkWhere })) as Record<string, string | null>[];
      const vals = groups.map((g) => g[field]);
      const named = [...new Set(vals.filter((v): v is string => !!v && v.trim() !== ''))].sort((a, b) => a.localeCompare(b));
      // Blank allotments are offered as their own choice, last.
      return vals.some((v) => !v || v.trim() === '') ? [...named, BLANK_LOCATION] : named;
    };

    const [items, projects, racks, containers, trays] = await Promise.all([
      this.prisma.inventoryItem.findMany({
        where: itemWhere,
        select: { name: true, stock: true, projectLinks: { select: { allottedQty: true } } },
        orderBy: { name: 'asc' },
        // Bounded: the dropdown is searchable, and an unbounded list would ship
        // the whole catalogue's names on every page load.
        take: 500,
      }),
      this.prisma.project.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: 'asc' } }),
      locationValues(LOCATION_FIELDS.rack),
      locationValues(LOCATION_FIELDS.container),
      locationValues(LOCATION_FIELDS.tray),
    ]);

    // "Has unallotted stock" is the same derived condition the list uses and is
    // not expressible in a Prisma where, so it is applied here over the same
    // bounded set rather than by a second trip to the database.
    const names = Array.from(new Set(
      items
        .filter((i) =>
          tab === 'allotted'
            ? true
            : this.num(i.stock) - i.projectLinks.reduce((sum, l) => sum + this.num(l.allottedQty), 0) > 0,
        )
        .map((i) => i.name)
        .filter(Boolean),
    ));
    return {
      itemNames: names,
      projects,
      qtyBands: InventoryAllocationService.QTY_BANDS,
      // BLANK_LOCATION in these means "no location of its own".
      racks, containers, trays,
      stockBands: [
        { value: 'out', label: 'Out of Stock' },
        { value: 'low', label: 'Low Stock' },
        { value: 'available', label: 'Available (In Stock)' },
      ],
    };
  }

  /**
   * The Allot Items page.
   *
   * `tab: 'allotted'` returns one row per (item, project) that actually holds
   * stock. `tab: 'unallotted'` returns one row per item with stock left over.
   * An item with 6 of 10 pens spread across projects appears in BOTH tabs —
   * which is the point: it genuinely has stock in both states, and each row is
   * separately actionable. A design where the item "moves" to Allotted on
   * first allotment would hide those 4 remaining pens behind a click.
   */
  async list(
    currentUser: AuthenticatedUser,
    opts: {
      tab: 'allotted' | 'unallotted';
      search?: string;
      projectId?: string;
      /** Exact item name, from the ITEM column filter. */
      itemName?: string;
      /** Band for the ALLOTTED / UNALLOTTED column filter. */
      qtyBand?: string;
      /** out | low | available, for the TOTAL STOCK column filter. */
      stockBand?: string;
      /** Rack / Container / Tray column filters (Allotted tab only). */
      location?: AllotLocationFilters;
      take?: number;
      skip?: number;
    },
  ) {
    const take = Math.min(Math.max(opts.take ?? 25, 1), 200);
    const skip = Math.max(opts.skip ?? 0, 0);
    // visibleWhere, not the bare department scope: the Allot page must show
    // exactly what the inventory list shows. Using the narrower scope here hid
    // shared items belonging to other departments — items the same user can see
    // and request on every other screen.
    const visible = this.visibleWhere(currentUser);
    // Same search as the Inventory table (normalised searchText, word-wise), so
    // "wd 40" or "xfl3010 102mec" finds here what it finds there. It was a plain
    // name contains, and "wd-40" found nothing on this page.
    const searchWhere = opts.search ? (searchTextWhere(opts.search) ?? nameSearchWhere(opts.search) ?? {}) : {};
    // The ITEM column filter is an exact pick from a dropdown; the search box is
    // a contains. They compose — pick an item, then search within it. Combined
    // under AND below: spread into one object, the item pick's `name` key used
    // to overwrite the search's and the search was silently dropped.
    const nameWhere = opts.itemName ? { name: opts.itemName } : {};
    const itemWhere = { AND: [visible, searchWhere, nameWhere] };
    const STOCK_BAND: Record<string, any> = {
      out: { status: 'OUT_OF_STOCK' },
      low: { status: 'LOW_STOCK' },
      available: { status: 'AVAILABLE' },
    };
    const stockWhere = opts.stockBand && STOCK_BAND[opts.stockBand] ? STOCK_BAND[opts.stockBand] : {};
    const band = this.qtyBandRange(opts.qtyBand);

    if (opts.tab === 'allotted') {
      // Rows are (item, project) pairs with a non-zero reservation.
      // Shared with filterOptions(), so the location dropdowns offer exactly
      // what this can return.
      const where = buildAllottedLinkWhere({
        itemWhere: { ...itemWhere, ...stockWhere },
        band,
        projectId: opts.projectId,
        location: opts.location,
      });
      const [links, total] = await Promise.all([
        this.prisma.inventoryItemProject.findMany({
          where,
          select: {
            allottedQty: true,
            rackAddress: true, containerName: true, trayNumber: true,
            project: { select: { id: true, name: true, isActive: true } },
            inventoryItem: {
              select: {
                id: true, name: true, unit: true, stock: true, category: true, departmentId: true,
                rackAddress: true, containerName: true, trayNumber: true,
              },
            },
          },
          orderBy: [{ inventoryItem: { name: 'asc' } }],
          take, skip,
        }),
        this.prisma.inventoryItemProject.count({ where }),
      ]);

      // How much of each item is spoken for IN TOTAL, not just on this page.
      // The page is a window over link rows ordered by item name, so an item
      // split across enough projects can straddle a page boundary — summing
      // the rows on screen would then report a remainder that is too large on
      // one page and too small on the next. One aggregate over the items on
      // this page gives the true figure regardless of where the page fell.
      const pageItemIds = [...new Set(links.map((l: any) => l.inventoryItem.id))];
      const allottedByItem = new Map<string, number>();
      if (pageItemIds.length > 0) {
        const sums = await this.prisma.inventoryItemProject.groupBy({
          by: ['inventoryItemId'],
          where: { inventoryItemId: { in: pageItemIds } },
          _sum: { allottedQty: true },
        });
        for (const row of sums) {
          allottedByItem.set(row.inventoryItemId, this.num(row._sum.allottedQty));
        }
      }
      return {
        items: links.map((l) => ({
          itemId: l.inventoryItem.id,
          name: l.inventoryItem.name,
          unit: l.inventoryItem.unit,
          category: l.inventoryItem.category,
          totalStock: this.num(l.inventoryItem.stock),
          projectId: l.project?.id ?? null,
          projectName: l.project?.name ?? '(deleted project)',
          projectIsActive: l.project?.isActive ?? false,
          allottedQty: this.num(l.allottedQty),
          // The allotment's own location, with no fallback — see the note in
          // breakdown(). itemRackAddress etc. below are carried separately for
          // the editor's placeholder and for the unallotted row, which DOES
          // sit at the item's address.
          rackAddress: l.rackAddress,
          containerName: l.containerName,
          trayNumber: l.trayNumber,
          itemRackAddress: l.inventoryItem.rackAddress,
          itemContainerName: l.inventoryItem.containerName,
          itemTrayNumber: l.inventoryItem.trayNumber,
          // What is left over on this item after every project's reservation.
          // Carried on each row so the page can show the remainder alongside
          // the splits without a second request, and correct even when the
          // item's rows span two pages.
          itemAllottedTotal: allottedByItem.get(l.inventoryItem.id) ?? 0,
          itemUnallotted: Math.max(
            0,
            this.num(l.inventoryItem.stock) - (allottedByItem.get(l.inventoryItem.id) ?? 0),
          ),
        })),
        total,
      };
    }

    // Unallotted: items whose stock exceeds the sum of their reservations.
    // Prisma cannot express "stock > SUM(child.qty)" in a where clause, so the
    // filtering is done in SQL. Both the filtering AND the pagination happen
    // there, so the response — and the work behind it — stay bounded no matter
    // how large the catalogue gets.
    const deptFilter = this.visibleDeptFilter(currentUser);

    // Every predicate as SQL, so nothing but the page of rows crosses the wire.
    const conds: Prisma.Sql[] = [Prisma.sql`i."deletedAt" IS NULL`];
    if (deptFilter.kind === 'scoped') {
      const alts: Prisma.Sql[] = [Prisma.sql`i."isShared" = true`];
      if (deptFilter.allowNull) alts.push(Prisma.sql`i."departmentId" IS NULL`);
      if (deptFilter.ids.length > 0) {
        alts.push(Prisma.sql`i."departmentId" IN (${Prisma.join(deptFilter.ids)})`);
      }
      conds.push(Prisma.sql`(${Prisma.join(alts, ' OR ')})`);
    } else if (deptFilter.kind === 'unknown') {
      // Fallback for a scope shape visibleDeptFilter could not read. Costs the
      // old id round-trip, but never widens what the caller can see.
      const scopedIds = await this.prisma.inventoryItem.findMany({
        where: { ...itemWhere, ...stockWhere },
        select: { id: true },
      });
      if (scopedIds.length === 0) return { items: [], total: 0 };
      conds.push(Prisma.sql`i.id IN (${Prisma.join(scopedIds.map((r) => r.id))})`);
    }
    // Word-wise over the normalised searchText — the raw-SQL twin of
    // searchTextWhere above. The two tabs have to agree about what a search
    // matches.
    if (opts.search) {
      for (const w of normaliseSearchText(opts.search).split(' ').filter(Boolean)) {
        conds.push(Prisma.sql`i."searchText" LIKE ${'%' + w + '%'}`);
      }
    }
    if (opts.itemName) conds.push(Prisma.sql`i.name = ${opts.itemName}`);
    const stockStatus = (stockWhere as any).status as string | undefined;
    if (stockStatus) conds.push(Prisma.sql`i.status = ${stockStatus}::"InventoryStatus"`);
    const whereSql = Prisma.join(conds, ' AND ');

    const havingSql = Prisma.sql`
      HAVING (i.stock - COALESCE(SUM(l."allottedQty"), 0)) >= ${band.min ?? 1}
         AND (i.stock - COALESCE(SUM(l."allottedQty"), 0)) <= ${band.max ?? Number.MAX_SAFE_INTEGER}`;

    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; name: string; unit: string | null; category: string; stock: string; allotted: string; unallotted: string }>
    >(Prisma.sql`
      SELECT i.id, i.name, i.unit, i.category::text AS category,
             i.stock::text AS stock,
             COALESCE(SUM(l."allottedQty"), 0)::text AS allotted,
             (i.stock - COALESCE(SUM(l."allottedQty"), 0))::text AS unallotted
        FROM "InventoryItem" i
        LEFT JOIN "InventoryItemProject" l ON l."inventoryItemId" = i.id
       WHERE ${whereSql}
       GROUP BY i.id, i.name, i.unit, i.category, i.stock
      ${havingSql}
       ORDER BY i.name ASC
       LIMIT ${take} OFFSET ${skip}
    `);
    const countRows = await this.prisma.$queryRaw<Array<{ n: bigint }>>(Prisma.sql`
      SELECT COUNT(*)::bigint AS n FROM (
        SELECT i.id
          FROM "InventoryItem" i
          LEFT JOIN "InventoryItemProject" l ON l."inventoryItemId" = i.id
         WHERE ${whereSql}
         GROUP BY i.id, i.stock
        ${havingSql}
      ) s
    `);
    return {
      items: rows.map((r) => ({
        itemId: r.id,
        name: r.name,
        unit: r.unit,
        category: r.category,
        totalStock: Number(r.stock),
        allottedTotal: Number(r.allotted),
        unallotted: Number(r.unallotted),
      })),
      total: Number(countRows[0]?.n ?? 0),
    };
  }

  /**
   * Set a project's allotment for an item to an absolute figure.
   *
   * Absolute rather than a delta on purpose: the page shows the current number,
   * so "make it 3" is what the user is actually expressing. A delta API would
   * double-apply on a double-click or a retry, and this is a number people will
   * nudge repeatedly.
   *
   * 0 removes the reservation but keeps the row, so the item stays tagged with
   * the project it belongs to — losing the tag on reaching zero would quietly
   * discard categorisation that predates this feature.
   */
  async setAllotment(
    currentUser: AuthenticatedUser,
    itemId: string,
    projectId: string,
    qty: number,
    /**
     * Optional per-project location. A key being ABSENT means "leave it as
     * it is"; present-but-empty means "clear it, fall back to the item's own
     * location". Those two have to stay distinguishable, or a quantity-only
     * edit from any caller that omits them would silently wipe the address.
     */
    location?: { rackAddress?: string | null; containerName?: string | null; trayNumber?: string | null },
  ) {
    this.assertMayAllot(currentUser);
    if (!Number.isFinite(qty) || qty < 0) {
      throw new BadRequestException('Allotted quantity must be zero or more.');
    }
    // Holding the role is not the same as being allowed to touch THIS item.
    await this.assertCanSeeItem(currentUser, itemId);

    return this.prisma.$transaction(async (tx) => {
      // Re-read inside the transaction: two clerks allotting the same item at
      // once must not both pass a check made against a stale total. The row
      // lock is what makes that true — under READ COMMITTED a plain re-read
      // still let both see the other's old figure and reserve past stock.
      await lockItemRows(tx, [itemId]);
      const item = await tx.inventoryItem.findFirst({
        where: { id: itemId, deletedAt: null },
        select: { id: true, name: true, unit: true, stock: true },
      });
      if (!item) throw new NotFoundException('Inventory item not found');

      const project = await tx.project.findUnique({ where: { id: projectId }, select: { id: true, name: true, isActive: true } });
      if (!project) throw new NotFoundException('Project not found');
      // An inactive project can have its allotment reduced or cleared, but not
      // increased — otherwise stock gets locked away behind a project nobody is
      // working on any more.
      const existing = await tx.inventoryItemProject.findUnique({
        where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
        select: { allottedQty: true },
      });
      const before = this.num(existing?.allottedQty);
      if (!project.isActive && qty > before) {
        throw new BadRequestException(`${project.name} is not an active project, so its allotment can only be reduced.`);
      }

      const others = await tx.inventoryItemProject.aggregate({
        where: { inventoryItemId: itemId, projectId: { not: projectId } },
        _sum: { allottedQty: true },
      });
      const allottedElsewhere = this.num(others._sum.allottedQty);
      const stock = this.num(item.stock);
      const ceiling = stock - allottedElsewhere;

      if (qty > ceiling) {
        // Say what the limit is and why, so the clerk doesn't have to work it
        // out from three numbers on a different screen.
        throw new BadRequestException(
          `Cannot allot ${qty} ${item.unit ?? 'units'} of ${item.name} to ${project.name}: ` +
            `stock is ${stock} and ${allottedElsewhere} is already allotted to other projects, ` +
            `so at most ${ceiling} can go here.`,
        );
      }

      // Build the location patch from only the keys the caller actually sent,
      // so an omitted field is left untouched rather than overwritten with
      // undefined. An empty string normalises to null — "" and null both mean
      // "no override", and storing one of each would make the fallback read
      // `?? item.rackAddress` behave differently for two values that look
      // identical in the UI.
      const loc: { rackAddress?: string | null; containerName?: string | null; trayNumber?: string | null } = {};
      for (const k of ['rackAddress', 'containerName', 'trayNumber'] as const) {
        if (location && k in location) {
          const v = location[k];
          loc[k] = typeof v === 'string' ? (v.trim() || null) : null;
        }
      }

      const saved = await tx.inventoryItemProject.upsert({
        where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
        create: { inventoryItemId: itemId, projectId, allottedQty: new Prisma.Decimal(qty), ...loc },
        update: { allottedQty: new Prisma.Decimal(qty), ...loc },
      });

      return {
        itemId, projectId, projectName: project.name,
        allottedQty: qty, previous: before, unallotted: ceiling - qty,
        rackAddress: saved.rackAddress, containerName: saved.containerName, trayNumber: saved.trayNumber,
      };
    });
  }

  /**
   * Move `qty` of one project's reservation to another project, or into the
   * unallotted pool when `toProjectId` is null — one transaction, relative
   * amounts.
   *
   * The Issue slip's "Move N" used to send two absolute PATCHes from figures
   * loaded when the slip opened. A second clerk's allotment saved in between
   * was overwritten by the first PATCH, and if the second PATCH failed the
   * donor had already given its share up to nobody. Here the donor is
   * decremented only if it holds at least `qty` at the moment of the write,
   * and both sides land together or not at all.
   *
   * Total reserved stock never grows (moving between projects keeps it equal,
   * moving to the pool shrinks it), so the stock ceiling cannot be crossed and
   * is not re-checked.
   */
  async moveAllotment(
    currentUser: AuthenticatedUser,
    itemId: string,
    fromProjectId: string,
    toProjectId: string | null,
    qty: number,
  ) {
    this.assertMayAllot(currentUser);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new BadRequestException('Move a quantity greater than zero.');
    }
    if (toProjectId === fromProjectId) {
      throw new BadRequestException('Pick a different project to move it to.');
    }
    await this.assertCanSeeItem(currentUser, itemId);

    return this.prisma.$transaction(async (tx) => {
      await lockItemRows(tx, [itemId]);
      const item = await tx.inventoryItem.findFirst({
        where: { id: itemId, deletedAt: null },
        select: { id: true, name: true, unit: true },
      });
      if (!item) throw new NotFoundException('Inventory item not found');

      const from = await tx.project.findUnique({ where: { id: fromProjectId }, select: { name: true } });
      if (!from) throw new NotFoundException('Project not found');
      const to = toProjectId
        ? await tx.project.findUnique({ where: { id: toProjectId }, select: { name: true, isActive: true } })
        : null;
      if (toProjectId && !to) throw new NotFoundException('Project not found');
      // Same rule as setAllotment: an inactive project can only shrink.
      if (to && !to.isActive) {
        throw new BadRequestException(`${to.name} is not an active project, so its allotment can only be reduced.`);
      }

      // The conditional half: only if the donor still holds `qty` now.
      const amount = new Prisma.Decimal(qty);
      const taken = await tx.inventoryItemProject.updateMany({
        where: { inventoryItemId: itemId, projectId: fromProjectId, allottedQty: { gte: amount } },
        data: { allottedQty: { decrement: amount } },
      });
      if (taken.count !== 1) {
        const now = await tx.inventoryItemProject.findUnique({
          where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId: fromProjectId } },
          select: { allottedQty: true },
        });
        throw new ConflictException(
          `${from.name} now holds ${this.num(now?.allottedQty)} ${item.unit ?? 'units'} of ${item.name}, not ${qty} — ` +
            'someone changed it since you opened this. Reload and try again.',
        );
      }
      if (toProjectId) {
        await tx.inventoryItemProject.upsert({
          where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId: toProjectId } },
          create: { inventoryItemId: itemId, projectId: toProjectId, allottedQty: amount },
          update: { allottedQty: { increment: amount } },
        });
      }
      return { itemId, fromProjectId, toProjectId, moved: qty };
    });
  }

  /**
   * The buckets a request may draw on, split out.
   *
   * A project draws on its OWN allotment first and the unallotted pool after.
   * It never touches another project's. A request with no project draws on
   * the unallotted pool alone.
   *
   * The order matters as much as the total: spending the tag first is what
   * keeps a reservation meaningful. Taking from the free pool first would
   * leave Watch's 60 sitting untouched while the 40 nobody claimed drains
   * away, and the next Watch request — the one the reservation was for —
   * would be the one that goes short.
   */
  async poolsFor(
    tx: Prisma.TransactionClient | PrismaClient,
    itemId: string,
    projectId: string | null,
  ): Promise<{ tag: number; free: number; total: number }> {
    // By id, archived or not: an issued loan on an item archived since can
    // still have its quantity corrected, and the soft-delete filter would read
    // its stock as 0 and refuse.
    const item = await tx.inventoryItem.findUnique({ where: { id: itemId, deletedAt: undefined }, select: { stock: true } });
    const sum = await tx.inventoryItemProject.aggregate({ where: { inventoryItemId: itemId }, _sum: { allottedQty: true } });
    const free = Math.max(0, round2(this.num(item?.stock) - this.num(sum._sum.allottedQty)));
    if (!projectId) return { tag: 0, free, total: free };
    const link = await tx.inventoryItemProject.findUnique({
      where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
      select: { allottedQty: true },
    });
    const tag = this.num(link?.allottedQty);
    return { tag, free, total: tag + free };
  }

  /**
   * How much of an item a given project may actually draw on, as one number.
   * `projectId: null` means the unallotted pool.
   */
  async availableFor(tx: Prisma.TransactionClient | PrismaClient, itemId: string, projectId: string | null): Promise<number> {
    return (await this.poolsFor(tx, itemId, projectId)).total;
  }

  /**
   * poolsFor() for a whole page of rows, in two queries instead of 2N.
   *
   * The issue queue shows up to 200 requests and every one needs to know what
   * its own project may draw on. Asking per row turned a page render into
   * four hundred round trips; the item set is small and the arithmetic is
   * trivial, so both tables come back once and the split is computed here.
   *
   * Keyed `itemId + ':' + (projectId ?? '')`, matching `poolsKey()`.
   */
  async poolsForMany(
    tx: Prisma.TransactionClient | PrismaClient,
    pairs: Array<{ itemId: string; projectId: string | null }>,
  ): Promise<Map<string, { tag: number; free: number; total: number }>> {
    const out = new Map<string, { tag: number; free: number; total: number }>();
    const itemIds = [...new Set(pairs.map((p) => p.itemId).filter(Boolean))];
    if (itemIds.length === 0) return out;

    const [items, links] = await Promise.all([
      tx.inventoryItem.findMany({ where: { id: { in: itemIds } }, select: { id: true, stock: true } }),
      tx.inventoryItemProject.findMany({
        where: { inventoryItemId: { in: itemIds } },
        select: { inventoryItemId: true, projectId: true, allottedQty: true },
      }),
    ]);

    const stock = new Map(items.map((i) => [i.id, this.num(i.stock)]));
    const allottedTotal = new Map<string, number>();
    const allottedTo = new Map<string, number>();
    for (const l of links) {
      const qty = this.num(l.allottedQty);
      allottedTotal.set(l.inventoryItemId, (allottedTotal.get(l.inventoryItemId) ?? 0) + qty);
      allottedTo.set(`${l.inventoryItemId}:${l.projectId}`, qty);
    }

    for (const { itemId, projectId } of pairs) {
      const free = Math.max(0, round2((stock.get(itemId) ?? 0) - (allottedTotal.get(itemId) ?? 0)));
      const tag = projectId ? (allottedTo.get(`${itemId}:${projectId}`) ?? 0) : 0;
      out.set(this.poolsKey(itemId, projectId), { tag, free, total: tag + free });
    }
    return out;
  }

  /** The key poolsForMany() maps by. One definition so lookups cannot drift. */
  poolsKey(itemId: string, projectId: string | null): string {
    return `${itemId}:${projectId ?? ''}`;
  }

  /**
   * Take `qty` out of the buckets a request draws on, refusing if they are short.
   *
   * Call this INSIDE the same transaction that decrements InventoryItem.stock,
   * always. The total and the breakdown have to move together or the two stop
   * agreeing — which is the one failure mode this design exists to prevent.
   *
   * Returns HOW MUCH came off the project's tag, which the caller must record.
   * The rest came from the unallotted pool, and that pool is derived, so there
   * is nothing to write for it — reducing `stock` shrinks it automatically.
   * The caller needs the split because the return path has to put each part
   * back where it came from; crediting all of it to the tag would quietly
   * enlarge the reservation at the free pool's expense.
   */
  async consume(
    tx: Prisma.TransactionClient,
    itemId: string,
    projectId: string | null,
    qty: number,
    context: { itemName?: string; unit?: string | null; projectName?: string } = {},
  ): Promise<number> {
    if (qty <= 0) return 0;
    await lockItemRows(tx, [itemId]);
    const pools = await this.poolsFor(tx, itemId, projectId);
    if (round2(pools.total) < round2(qty)) {
      const unit = context.unit ?? 'units';
      const what = `${qty} ${unit}${context.itemName ? ` of ${context.itemName}` : ''}`;
      const project = context.projectName ?? 'this project';
      // Say which bucket is short and how much each holds. A bare "not enough
      // stock" sends the clerk hunting for parts that are on the shelf and
      // simply spoken for.
      throw new BadRequestException(
        projectId
          ? `Only ${pools.total} available to ${project} — ${pools.tag} allotted to it and ${pools.free} unallotted — ` +
            `so ${what} cannot be issued. The rest is reserved for other projects: ` +
            `free some up on the Allot Items page, or issue what is available and indent for the remainder.`
          : `Only ${pools.free} unallotted, so ${what} cannot be issued. ` +
            `The rest of the stock is reserved for specific projects — free some up on the Allot Items page.`,
      );
    }
    const fromTag = Math.min(qty, pools.tag);
    if (projectId && fromTag > 0) {
      await tx.inventoryItemProject.update({
        where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
        data: { allottedQty: { decrement: new Prisma.Decimal(fromTag) } },
      });
    }
    return fromTag;
  }

  /**
   * The mirror of consume(), for returns and issue corrections: put `qty` back
   * where it came from.
   *
   * `toTag` is how much of `qty` was taken off the project's tag in the first
   * place — the number consume() returned and the caller stored. Only that
   * much goes back on the tag; the remainder returns to the unallotted pool,
   * which needs no write because incrementing `stock` grows it by definition.
   *
   * `create` on a missing link rather than failing: a project's allotment can
   * legitimately have been cleared to 0 (or the row removed) between issue and
   * return, and a return must never be blocked by bookkeeping — the stock is
   * physically back on the shelf either way.
   */
  async release(
    tx: Prisma.TransactionClient,
    itemId: string,
    projectId: string | null,
    qty: number,
    toTag: number = qty,
  ): Promise<void> {
    const amount = Math.max(0, Math.min(qty, toTag));
    if (amount <= 0 || !projectId) return;
    const project = await tx.project.findUnique({ where: { id: projectId }, select: { id: true } });
    if (!project) return; // project deleted since issue — the stock still returns to the pool
    await tx.inventoryItemProject.upsert({
      where: { inventoryItemId_projectId: { inventoryItemId: itemId, projectId } },
      create: { inventoryItemId: itemId, projectId, allottedQty: new Prisma.Decimal(amount) },
      update: { allottedQty: { increment: new Prisma.Decimal(amount) } },
    });
  }

  /**
   * Integrity check for the cross-table half of the invariant, which no CHECK
   * constraint can cover. Returns the offenders, empty when healthy — same
   * shape as the FK sweep, so it can be run on a schedule or after a bad import.
   */
  async verify() {
    const rows = await this.prisma.$queryRaw<
      Array<{ id: string; name: string; stock: string; allotted: string }>
    >(Prisma.sql`
      SELECT i.id, i.name, i.stock::text AS stock, COALESCE(SUM(l."allottedQty"),0)::text AS allotted
        FROM "InventoryItem" i
        JOIN "InventoryItemProject" l ON l."inventoryItemId" = i.id
       WHERE i."deletedAt" IS NULL
       GROUP BY i.id, i.name, i.stock
      HAVING COALESCE(SUM(l."allottedQty"),0) > i.stock
       ORDER BY i.name
    `);
    return {
      healthy: rows.length === 0,
      overAllotted: rows.map((r) => ({
        itemId: r.id, name: r.name, stock: Number(r.stock), allotted: Number(r.allotted),
        excess: Number(r.allotted) - Number(r.stock),
      })),
    };
  }
}

/**
 * Lock inventory rows for the rest of the transaction (SELECT … FOR UPDATE).
 *
 * Every check of "is there enough unreserved stock" reads stock and the sum of
 * allotments, then writes. Two of those at the same moment — two issues from
 * the free pool, two clerks allotting, an allotment racing a write-off — each
 * passed against the other's old numbers, and reservations ended up above
 * stock. Locking the item row first serialises them per item; different items
 * never wait on each other. Ids are sorted so two transactions locking the
 * same set can never deadlock.
 */
export async function lockItemRows(tx: { $queryRawUnsafe: (q: string, ...v: unknown[]) => Promise<unknown> }, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)].filter(Boolean).sort();
  if (unique.length === 0) return;
  await tx.$queryRawUnsafe(
    `SELECT id FROM "InventoryItem" WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
    unique,
  );
}

/**
 * Quantities are stored to two decimal places, but JavaScript subtracts them
 * in binary: 0.30 − 0.10 is 0.19999…, so issuing exactly the 0.2 that was free
 * was refused as "only 0.19999 available". Every figure compared here is
 * rounded back to the two places the database keeps.
 */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

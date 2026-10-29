import { Injectable } from '@nestjs/common';
import { PrismaClient, InventoryEventType, ItemDisposition, InventoryEventSource } from '@prisma/client';
import { LOW_STOCK_THRESHOLD } from '../common/config/thresholds';
import { buildInventoryEventWhere } from './inventory-event-where.util';

@Injectable()
export class InventoryEventService {
  constructor(private prisma: PrismaClient) {}

  /**
   * Log an inventory event and update lifetime counters.
   */
  async logEvent(
    tx: any,
    data: {
      inventoryItemId: string;
      eventType: InventoryEventType;
      quantityChange: number;
      stockAfter: number;
      performedById: string;
      componentRequestId?: string;
      indentId?: string;
      disposition?: ItemDisposition;
      /**
       * How the stock arrived, where that is a distinct question — typing one
       * item in, importing a spreadsheet, and taking a delivery are the same
       * eventType with very different provenance. Left unset on movements
       * where the linked request already says where it went.
       */
      source?: InventoryEventSource;
      notes?: string;
    }
  ) {
    return tx.inventoryEvent.create({ data });
  }

  /**
   * Get all events with filters for the audit trail.
   */
  async getEvents(filters: {
    eventType?: InventoryEventType;
    inventoryItemId?: string;
    from?: string;
    to?: string;
    performedById?: string;
    /** Drill-down: every event belonging to one component request. */
    componentRequestId?: string;
    /** How the stock arrived — see InventoryEventSource. */
    source?: InventoryEventSource;
    disposition?: ItemDisposition;
    search?: string;
    itemName?: string;
    requestSerial?: string;
    requestedById?: string;
    notes?: string;
    take?: number;
    skip?: number;
  }) {
    const where = buildInventoryEventWhere(filters);

    const [events, total, agg] = await Promise.all([
      this.prisma.inventoryEvent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        // Capped, like every other paginated endpoint here. Uncapped, one
        // request returned the entire table: at 401,487 events that is a
        // ~350 MB response assembled in memory with its joins. Nothing needs
        // more than a page — the CSV export is rendered server-side now.
        take: Math.min(filters.take || 200, 500),
        skip: filters.skip || 0,
        include: {
          inventoryItem: { select: { id: true, name: true, unit: true, category: true } },
          performedBy: { select: { id: true, name: true, email: true } },
          // `id` so the trail can link a row to that request's own history;
          // `createdBy` is the person who ASKED for the part, which is not the
          // person in `performedBy` — that is whoever moved the stock, almost
          // always the same storekeeper on every row.
          componentRequest: { select: { id: true, serialNo: true, status: true, issuedAt: true, createdBy: { select: { id: true, name: true } }, returnRecord: { select: { condition: true } } } },
          indent: { select: { serialNo: true, status: true } },
        },
      }),
      this.prisma.inventoryEvent.count({ where }),
      // Full-set sum of the quantity delta for the SAME filter. Lets the
      // Returns page show an accurate "total units returned" tile without
      // pulling every event into the browser — the page only holds 10 rows.
      this.prisma.inventoryEvent.aggregate({ where, _sum: { quantityChange: true } }),
    ]);

    return { events, total, sumQuantityChange: agg._sum.quantityChange ?? 0 };
  }

  /** How many of the most recent distinct request serials / notes to offer. */
  static readonly RECENT_OPTION_CAP = 500;

  /**
   * Dropdown contents for the audit trail's Item / Request / Requested by /
   * Notes column filters, so they search the whole trail rather than the page
   * on screen.
   *
   * Built on buildInventoryEventWhere — the list's own predicate — so an option
   * is always a value some listed event carries. The list is not department-
   * scoped (the endpoint is SUPER_ADMIN / INVENTORY only); if it ever is, the
   * scope belongs in that builder and these options inherit it.
   *
   * Items and requesters are bounded by nature (one per item / person).
   * Request serials and notes grow with every movement, so those are the
   * RECENT_OPTION_CAP most recently used — distinct values chosen in the
   * database, never by pulling the trail through the app. Older ones are still
   * reachable through the search box.
   *
   * `deletedAt: undefined` on the soft-deleted models: the trail keeps showing
   * events of an archived item, a deleted request or a removed user, so the
   * filters have to be able to offer them too.
   */
  async getEventFilterOptions() {
    const base = buildInventoryEventWhere({});
    const cap = InventoryEventService.RECENT_OPTION_CAP;
    const [items, requesters, requestGroups, noteGroups] = await Promise.all([
      this.prisma.inventoryItem.findMany({
        where: { deletedAt: undefined, events: { some: base } },
        select: { name: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.user.findMany({
        where: { deletedAt: undefined, requestsCreated: { some: { inventoryEvents: { some: base } } } },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
      }),
      // Untyped: Prisma's groupBy generics recurse forever on an aggregate orderBy.
      (this.prisma.inventoryEvent as any).groupBy({
        by: ['componentRequestId'],
        where: { AND: [base, { componentRequestId: { not: null } }] },
        _max: { createdAt: true },
        orderBy: { _max: { createdAt: 'desc' } },
        take: cap,
      }) as Promise<{ componentRequestId: string | null }[]>,
      (this.prisma.inventoryEvent as any).groupBy({
        by: ['notes'],
        where: { AND: [base, { notes: { not: null } }, { notes: { not: '' } }] },
        _max: { createdAt: true },
        orderBy: { _max: { createdAt: 'desc' } },
        take: cap,
      }) as Promise<{ notes: string | null }[]>,
    ]);

    const requestIds = requestGroups.map((g) => g.componentRequestId).filter((id): id is string => !!id);
    const requests = requestIds.length === 0 ? [] : await this.prisma.componentRequest.findMany({
      where: { deletedAt: undefined, id: { in: requestIds } },
      select: { serialNo: true },
    });

    const distinctSorted = (vals: (string | null | undefined)[]) =>
      [...new Set(vals.filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b));

    return {
      itemNames: distinctSorted(items.map((i) => i.name)),
      requestSerials: distinctSorted(requests.map((r) => r.serialNo)),
      requesters: requesters.filter((u) => !!u.name),
      notes: distinctSorted(noteGroups.map((g) => g.notes)),
    };
  }

  /**
   * Dashboard stats.
   */
  async getDashboardStats() {
    const [
      totalUniqueItems,
      items,
      overdueCount,
      inUseCount,
      recentEvents,
      stockByCategory,
    ] = await Promise.all([
      this.prisma.inventoryItem.count(),
      this.prisma.inventoryItem.aggregate({
        _sum: {
          stock: true,
          totalReceived: true,
          totalIssued: true,
          totalReturned: true,
          totalDisposed: true,
        },
      }),
      this.prisma.componentRequest.count({ where: { status: 'OVERDUE' } }),
      // "Currently issued" (the dashboard tile) = items physically in a user's
      // hands right now. Includes RETURN_REQUESTED — a return was raised but
      // inventory hasn't taken the item back yet, so it's still with the user —
      // matching the History page's identically labelled filter. RETURNED is
      // excluded (already back on the shelf).
      this.prisma.componentRequest.count({ where: { status: { in: ['IN_USE', 'OVERDUE', 'RETURN_REQUESTED'] } } }),
      this.prisma.inventoryEvent.findMany({
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: {
          inventoryItem: { select: { name: true, unit: true } },
          performedBy: { select: { name: true } },
        },
      }),
      this.prisma.inventoryItem.groupBy({
        by: ['category'],
        _sum: { stock: true },
        _count: true,
      }),
    ]);

    const lowStockCount = await this.prisma.inventoryItem.count({ where: { stock: { gt: 0, lt: LOW_STOCK_THRESHOLD } } });
    const outOfStockCount = await this.prisma.inventoryItem.count({ where: { stock: 0 } });

    // Disposition breakdown
    const dispositionCounts = await this.prisma.componentRequest.groupBy({
      by: ['disposition'],
      _count: true,
      where: { disposition: { not: null } },
    });

    return {
      totalUniqueItems,
      totalInStock: items._sum.stock || 0,
      totalReceived: items._sum.totalReceived || 0,
      totalIssued: items._sum.totalIssued || 0,
      totalReturned: items._sum.totalReturned || 0,
      totalDisposed: items._sum.totalDisposed || 0,
      lowStockCount,
      outOfStockCount,
      overdueCount,
      inUseCount,
      recentEvents,
      stockByCategory: stockByCategory.map(s => ({
        category: s.category,
        totalStock: s._sum.stock || 0,
        itemCount: s._count,
      })),
      dispositionBreakdown: dispositionCounts.map(d => ({
        disposition: d.disposition,
        count: d._count,
      })),
    };
  }
}

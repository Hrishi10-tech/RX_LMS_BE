import { InventoryEventType, InventoryEventSource, ItemDisposition } from '@prisma/client';
import { searchTextWhere } from './item-name.util';
import { normaliseSerialSearch } from '../common/utils/serial-search.util';

/**
 * The audit trail's filter predicate, in one place.
 *
 * The list endpoint and the CSV export both need it, and they must agree: an
 * export that selects a different set from the table it was launched from is
 * worse than no export, because the discrepancy is invisible. A shared function
 * rather than two copies is the only way that stays true after the next filter
 * is added.
 *
 * A plain function, not a service method: ExportsService is a @Global provider
 * that InventoryModule already injects, so having it inject back would risk a
 * dependency cycle for something that needs no state at all.
 */
export interface InventoryEventFilters {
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
  /** Item column filter: an exact item name, as /events/filter-options lists them. */
  itemName?: string;
  /** Request column filter: an exact request serial (REQ-…). */
  requestSerial?: string;
  /** Requested-by column filter: the id of the user who raised the request. */
  requestedById?: string;
  /** Notes column filter: the exact note text. */
  notes?: string;
}

const isBareDate = (v?: string) => /^\d{4}-\d{2}-\d{2}$/.test((v || '').trim());

const parseBoundary = (v?: string): Date | undefined => {
  if (!v) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

export function buildInventoryEventWhere(filters: InventoryEventFilters): Record<string, any> {
  const where: any = {};
  if (filters.eventType) where.eventType = filters.eventType;
  if (filters.inventoryItemId) where.inventoryItemId = filters.inventoryItemId;
  if (filters.disposition) where.disposition = filters.disposition;
  if (filters.performedById) where.performedById = filters.performedById;
  if (filters.componentRequestId) where.componentRequestId = filters.componentRequestId;
  if (filters.source) where.source = filters.source;

  // Column filters — exact picks from /inventory/events/filter-options, whose
  // values come from these same fields, so a pick always matches its rows.
  // Combined under AND rather than as top-level keys: the search below puts
  // `inventoryItem` / `componentRequest` conditions inside an OR, and keeping
  // every relation condition in its own AND entry means none can overwrite
  // another.
  const and: any[] = [];
  if (filters.itemName) and.push({ inventoryItem: { name: filters.itemName } });
  if (filters.requestSerial) and.push({ componentRequest: { serialNo: filters.requestSerial } });
  if (filters.requestedById) and.push({ componentRequest: { createdById: filters.requestedById } });
  if (filters.notes) and.push({ notes: filters.notes });
  if (and.length > 0) where.AND = and;

  if (filters.from || filters.to) {
    const range: any = {};
    const from = parseBoundary(filters.from);
    if (from) range.gte = from;
    const to = parseBoundary(filters.to);
    if (to) {
      // A bare `YYYY-MM-DD` means the whole of that day. `new Date('2026-09-15')`
      // is midnight at the START of it, so a plain `lte` dropped every event ON
      // the to-date — and the export, sharing this predicate, lost the last day
      // with it.
      //
      // A value carrying a time is an exact instant and is honoured as given.
      // This process runs in UTC and the browser does not, so a local day is
      // not a UTC day: the audit table's Date column filter sends the two
      // instants that bound the day the user actually sees, and widening those
      // to a UTC day would hand back rows the table never showed.
      if (isBareDate(filters.to)) to.setHours(23, 59, 59, 999);
      range.lte = to;
    }
    // Both bounds unparseable leaves `createdAt` unset rather than sending
    // Prisma an Invalid Date, which surfaces as a 500 on a typo'd query string.
    if (range.gte || range.lte) where.createdAt = range;
  }

  const s = filters.search?.trim();
  if (s) {
    // The item by the same normalised search as the Inventory table ("wd 40"
    // finds WD-40 here too), plus who did it and the request it belongs to —
    // the table shows those columns and "teja" used to find nothing.
    const itemByText = searchTextWhere(s);
    where.OR = [
      { notes: { contains: s, mode: 'insensitive' } },
      { inventoryItem: { name: { contains: s, mode: 'insensitive' } } },
      ...(itemByText ? [{ inventoryItem: itemByText }] : []),
      { performedBy: { name: { contains: s, mode: 'insensitive' } } },
      { componentRequest: { serialNo: { contains: normaliseSerialSearch(s), mode: 'insensitive' } } },
      { componentRequest: { createdBy: { name: { contains: s, mode: 'insensitive' } } } },
    ];
  }
  return where;
}

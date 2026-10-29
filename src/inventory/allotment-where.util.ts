import { Prisma } from '@prisma/client';

/**
 * The Allotted tab's row predicate, in one place.
 *
 * The list and its filter-options both need it. Built once, the dropdowns can
 * only offer locations from rows the same caller could be shown — the item
 * visibility scope (department + shared) rides in through `itemWhere`, so an
 * admin is never offered a rack from a department they cannot see.
 */

/** Option value meaning "this allotment has no location of its own". */
export const BLANK_LOCATION = '__blank__';

/** The Rack / Container / Tray column filters, keyed as the query string sends them. */
export interface AllotLocationFilters {
  rack?: string;
  container?: string;
  tray?: string;
}

export const LOCATION_FIELDS = {
  rack: 'rackAddress',
  container: 'containerName',
  tray: 'trayNumber',
} as const;

export interface AllottedLinkWhereOpts {
  /** Item-side predicate: visibility scope, plus search / item / stock filters. */
  itemWhere: Prisma.InventoryItemWhereInput;
  /** Quantity band for the ALLOTTED column; empty for "any non-zero". */
  band?: { min?: number; max?: number };
  projectId?: string;
  location?: AllotLocationFilters;
}

/**
 * One row per (item, project) holding a non-zero reservation, narrowed by the
 * given filters.
 *
 * Location filters match the allotment's OWN columns, with no fallback to the
 * item's — the same value the table shows. BLANK_LOCATION matches an
 * allotment with nothing set (null or empty), which the table shows blank.
 */
export function buildAllottedLinkWhere(opts: AllottedLinkWhereOpts): Prisma.InventoryItemProjectWhereInput {
  const band = opts.band ?? {};
  const where: Prisma.InventoryItemProjectWhereInput = {
    // The band replaces the plain "> 0" when one is chosen; a band always
    // starts at 1 or more, so a zero row can never slip in either way.
    allottedQty: band.min !== undefined || band.max !== undefined
      ? { gte: band.min ?? 1, ...(band.max !== undefined ? { lte: band.max } : {}) }
      : { gt: 0 },
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    inventoryItem: opts.itemWhere,
  };

  const and: Prisma.InventoryItemProjectWhereInput[] = [];
  for (const [key, field] of Object.entries(LOCATION_FIELDS) as [keyof AllotLocationFilters, string][]) {
    const value = opts.location?.[key];
    if (!value) continue;
    and.push(
      value === BLANK_LOCATION
        ? { OR: [{ [field]: null }, { [field]: '' }] }
        : { [field]: value },
    );
  }
  if (and.length > 0) where.AND = and;
  return where;
}

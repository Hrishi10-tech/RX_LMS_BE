import { Prisma } from '@prisma/client';

/**
 * Models that carry a `deletedAt DateTime?` column. The Prisma soft-delete
 * middleware auto-filters reads on these. Anything that needs to see ALL rows
 * (e.g. generators that must avoid colliding with soft-deleted unique values)
 * must explicitly bypass that filter — typically by passing
 * `where: { deletedAt: undefined }` in the query.
 *
 * Keep this list as the single source of truth: both the middleware and any
 * other consumer should import from here. Adding a new soft-delete model
 * should require touching only this constant.
 */
export const SOFT_DELETE_MODELS: ReadonlySet<Prisma.ModelName> = new Set([
  'User',
  'Indent',
  'ComponentRequest',
  'InventoryItem',
  'BomList',
  'Subscription',
]);

// Same set in the camelCase form Prisma's runtime client uses for accessors
// (`prisma.indent` / `prisma.componentRequest`). Convenience for helpers that
// don't have access to the typed enum.
export const SOFT_DELETE_MODELS_CAMEL: ReadonlySet<string> = new Set(
  Array.from(SOFT_DELETE_MODELS).map(m => m[0].toLowerCase() + m.slice(1)),
);

import { Prisma } from '@prisma/client';

/** Models with a single `id` column — the only ones a tie-break can use. */
const MODELS_WITH_ID = new Set(
  Prisma.dmmf.datamodel.models.filter((m) => m.fields.some((f) => f.name === 'id' && f.isId)).map((m) => m.name),
);

/**
 * A paged query must sort on something unique, or pages overlap.
 *
 * Nearly every list here sorts by a date alone (createdAt, approvedAt…). Rows
 * written in one transaction share that date, and Postgres is free to return
 * ties in a different order on each query — so page 2 can repeat a row from
 * page 1 and skip another. A screen that loads a long list in chunks of 200
 * (production has 316 requests) showed a duplicate and lost a row with no
 * error anywhere. Appending `id` as the last key makes every order total, and
 * changes nothing visible: it only decides between rows that were tied.
 *
 * Only for findMany with `take` (a page) and an explicit orderBy; returns the
 * args unchanged otherwise.
 */
export function withStableOrder(model: string | undefined, args: any): any {
  if (!model || !MODELS_WITH_ID.has(model) || !args || args.take === undefined || !args.orderBy) return args;
  const keys = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
  if (keys.some((k: any) => k && typeof k === 'object' && 'id' in k)) return args;
  return { ...args, orderBy: [...keys, { id: 'asc' }] };
}

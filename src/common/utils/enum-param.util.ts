import { BadRequestException } from '@nestjs/common';

/**
 * Runtime validation for enum-typed QUERY parameters.
 *
 * `@Query('category') category?: AssetCategory` is a compile-time cast only —
 * at runtime the caller can send anything, and an unknown string sails straight
 * into `where.category` where Prisma rejects it with a
 * `PrismaClientValidationError` → HTTP 500. These helpers turn that into a
 * clean 400 that names the parameter and lists the allowed values.
 *
 * Message shape mirrors the existing body-level guard in
 * `FixedAssetsService.validateAssetFields` so the API speaks one dialect
 * whether the bad enum arrived in a body or a query string.
 */
type EnumLike = Record<string, string>;

/**
 * Validate a single enum query param.
 * Omitted / empty → `undefined` (no filter), preserving existing behaviour.
 */
export function parseEnumParam<T extends EnumLike>(
  value: string | undefined | null,
  enumObj: T,
  paramName: string,
): T[keyof T] | undefined {
  if (value === undefined || value === null) return undefined;
  const v = String(value).trim();
  if (!v) return undefined;
  const allowed = Object.values(enumObj) as string[];
  if (!allowed.includes(v)) {
    throw new BadRequestException(`Invalid ${paramName}: "${v}". Allowed: ${allowed.join(', ')}.`);
  }
  return v as T[keyof T];
}

/**
 * List variant for params that accept a comma-separated set (e.g. the
 * `status` / `excludeStatus` pair the history surfaces pass). Every element is
 * validated; blanks are dropped exactly as the downstream `splitCsv` helpers
 * already do. Omitted / all-blank → `undefined`.
 */
function parseEnumListParam<T extends EnumLike>(
  value: string | undefined | null,
  enumObj: T,
  paramName: string,
): T[keyof T][] | undefined {
  if (value === undefined || value === null) return undefined;
  const parts = String(value).split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  return parts.map((p) => parseEnumParam(p, enumObj, paramName) as T[keyof T]);
}

/**
 * Same as `parseEnumListParam` but hands back the normalised comma-separated
 * STRING, for the services that take a CSV string and split it themselves
 * (`RequestsService.findAll`, `ExportsService.applyStatusAndDeletedScope`).
 * Keeps the wire contract identical while making the values trustworthy.
 */
export function parseEnumCsvParam<T extends EnumLike>(
  value: string | undefined | null,
  enumObj: T,
  paramName: string,
): string | undefined {
  return parseEnumListParam(value, enumObj, paramName)?.join(',');
}

/**
 * Validate a param against a fixed set of allowed literal strings (not a Prisma
 * enum) — e.g. the export `dateField` vocab. Same 400 shape as the enum
 * helpers, so `?dateField=bogus` reads like `?format=bogus` already does.
 */
export function parseChoiceParam<T extends string>(
  value: string | undefined | null,
  allowed: readonly T[],
  paramName: string,
): T | undefined {
  if (value === undefined || value === null) return undefined;
  const v = String(value).trim();
  if (!v) return undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    throw new BadRequestException(`Invalid ${paramName}: "${v}". Allowed: ${allowed.join(', ')}.`);
  }
  return v as T;
}

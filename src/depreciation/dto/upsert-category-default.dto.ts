import { IsEnum, IsInt, IsNumber, IsOptional, IsString, MaxLength, Max, Min } from 'class-validator';
import { DepreciationMethod } from '@prisma/client';

/**
 * Body of PUT /depreciation/category-defaults/:category — Finance edits the
 * per-category defaults that newly-created assets inherit.
 *
 * The category itself comes from the URL param (not this body) since the
 * route is the canonical address of the row being upserted.
 */
export class UpsertCategoryDefaultDto {
  // The only required field — without a useful life there's nothing to
  // divide cost over. Lower bound = 1 month so "expense at purchase"
  // can be modeled by setting life=1 + method=NONE.
  @IsInt()
  @Min(1)
  @Max(600) // 50 years is a generous ceiling; anything higher is almost certainly a typo
  usefulLifeMonths!: number;

  // Stored as a percentage (0–100) of original cost. Auditors expect
  // either 0 (most equipment, conservative) or 5 (Indian Cos. Act
  // Schedule II default).
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  salvageValuePercent?: number;

  @IsOptional()
  @IsEnum(DepreciationMethod)
  depreciationMethod?: DepreciationMethod;

  // Free-form legal reference shown to auditors — e.g. "Cos. Act 2013 Sch II".
  // Capped because the UI surfaces it as a one-line caption.
  @IsOptional()
  @IsString()
  @MaxLength(200)
  legalReference?: string | null;
}

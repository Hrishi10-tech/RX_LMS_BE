import { IsString, IsNumber, IsOptional, IsEnum, Min, Max, IsNotEmpty, Matches, MaxLength, ValidateIf } from 'class-validator';
import { Transform } from 'class-transformer';
import { ComponentCategory } from '@prisma/client';

// Postgres `Decimal(14, 2)` schema cap is 999,999,999,999.99 (~₹1 trillion).
// We cap qty × unitAmount well under that — both inputs constrained so
// even the worst-case product can't overflow at INSERT time. Earlier
// version capped each at 999M which let qty=999M × unitAmount=999M
// multiply into ~10^18, far above the column's 10^12 ceiling, and the
// DB threw a 500. Realistic upper bounds for a lab:
//   - qty:        100,000 (rolls of small components — way past need)
//   - unitAmount: 10,000,000 (₹1 crore — bigger than any single
//                             instrument we'd realistically buy on
//                             one indent line)
// Product ceiling = 10^12 = ₹1 trillion = within Decimal(14,2).
const QTY_CAP = 100_000;
const UNIT_AMOUNT_CAP = 10_000_000;

export class CreateIndentItemDto {
  @IsString()
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsNotEmpty({ message: 'Item name is required.' })
  @MaxLength(255, { message: 'Item name must be 255 characters or fewer.' })
  name!: string;

  // Drives tech-approval gating via CategorySetting.
  @IsOptional()
  @IsEnum(ComponentCategory)
  category?: ComponentCategory;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  partNumber?: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  @Max(QTY_CAP, { message: `qty cannot exceed ${QTY_CAP.toLocaleString('en-IN')}` })
  qty!: number;

  @IsString()
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsNotEmpty({ message: 'unit is required.' })
  unit!: string;

  @IsNumber()
  @Min(0, { message: 'unitAmount cannot be negative' })
  @Max(UNIT_AMOUNT_CAP, { message: `unitAmount cannot exceed ${UNIT_AMOUNT_CAP.toLocaleString('en-IN')}` })
  unitAmount!: number;

  @IsString()
  currency!: string;

  // Optional — procurement can source an item without a pre-set link.
  // The schema column is non-null, so a blank field is stored as '' (the
  // service also defaults undefined/null → ''). Trim first so " " collapses
  // to blank. WHEN a URL is supplied it must be a real http(s) link — not a
  // `javascript:`, `data:`, `file:` or other pseudo-protocol that could
  // trigger XSS when rendered as a clickable link downstream — so the format
  // check is gated by @ValidateIf to run only on a non-empty value.
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @ValidateIf((o) => typeof o.url === 'string' && o.url.length > 0)
  @IsString()
  @Matches(/^https?:\/\/[^\s]+$/i, {
    message: 'Product URL must start with http:// or https:// (no javascript:, data:, or other pseudo-protocols).',
  })
  @MaxLength(2048, { message: 'Product URL is too long.' })
  url?: string;

  @IsString()
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsNotEmpty({ message: 'Purpose is required.' })
  purpose!: string;
}

import { IsEnum, IsNumber, IsOptional, IsString, Min, IsUrl, IsIn, MaxLength, ValidateIf } from 'class-validator';
import { ComponentCategory } from '@prisma/client';
import { ALLOWED_CURRENCIES } from '../../common/config/thresholds';

/**
 * Body shape for POST /bom-lists/:id/custom-items — user-typed line that
 * isn't in our inventory catalog. Bundled into the procurement indent at
 * submit time. `name`, `qty`, `unit` are the minimum required to send to
 * procurement; everything else is optional hint.
 */
export class CreateBomListCustomItemDto {
  @IsString()
  name!: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  qty!: number;

  @IsString()
  unit!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedUnitAmount?: number;

  // Currency the estimated unit price is in. Restricted to the FX table's
  // known set so totals can always convert it to INR. Defaults to INR.
  @IsOptional()
  @IsIn(ALLOWED_CURRENCIES)
  currency?: string;

  @IsOptional()
  @IsEnum(ComponentCategory)
  category?: ComponentCategory;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  partNumber?: string;

  // Optional vendor link — but when present it must be a real http(s) URL
  // (the row renders it as an <a href> and procurement clicks through). Empty
  // string / omitted is allowed (ValidateIf skips it) so the field can be
  // cleared; a bare word like "cVendor URL" or a protocol-less domain fails.
  @ValidateIf((o) => o.url !== undefined && o.url !== null && o.url !== '')
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Vendor URL must be a valid link starting with http:// or https://' })
  @MaxLength(500)
  url?: string;

  @IsOptional()
  @IsString()
  purpose?: string;
}

/**
 * Body shape for PATCH /bom-lists/:id/custom-items/:customItemId — every
 * field is optional, only supplied fields get updated.
 */
export class UpdateBomListCustomItemDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  qty?: number;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedUnitAmount?: number;

  @IsOptional()
  @IsIn(ALLOWED_CURRENCIES)
  currency?: string;

  @IsOptional()
  @IsEnum(ComponentCategory)
  category?: ComponentCategory;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  partNumber?: string;

  // Optional vendor link — but when present it must be a real http(s) URL
  // (the row renders it as an <a href> and procurement clicks through). Empty
  // string / omitted is allowed (ValidateIf skips it) so the field can be
  // cleared; a bare word like "cVendor URL" or a protocol-less domain fails.
  @ValidateIf((o) => o.url !== undefined && o.url !== null && o.url !== '')
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Vendor URL must be a valid link starting with http:// or https://' })
  @MaxLength(500)
  url?: string;

  @IsOptional()
  @IsString()
  purpose?: string;
}

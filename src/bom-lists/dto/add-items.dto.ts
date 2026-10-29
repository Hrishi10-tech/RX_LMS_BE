import { IsArray, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUrl, IsUUID, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Nature, DurationUnit } from '@prisma/client';
import { ALLOWED_CURRENCIES } from '../../common/config/thresholds';

export class BomListItemInputDto {
  @IsUUID()
  inventoryItemId!: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  qty!: number;

  // Per-line nature override. Defaults to PERMANENT in the DB if omitted.
  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  // Per-line loan window for Temporary items. Different items often have
  // genuinely different loan needs (solder station ≠ test jig), so the
  // duration is per-row rather than list-level. Omit to inherit the
  // parent BomList's durationValue/durationUnit. Ignored for Permanent.
  @IsOptional()
  @IsInt()
  @Min(1)
  durationValue?: number;

  @IsOptional()
  @IsEnum(DurationUnit)
  durationUnit?: DurationUnit;

  @IsOptional()
  @IsString()
  notes?: string;

  // Procurement-bound fields — only meaningful when the line ends up
  // routing to an indent (qty > stock at submit time). Optional here so
  // the bulk-add path stays lightweight; the editor PATCHes them in once
  // the requester sees the out-of-stock chip.
  @IsOptional()
  @IsString()
  purpose?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedUnitAmount?: number;

  // Currency the estimated unit price is in. Restricted to the FX table's
  // known set so totals can always convert it to INR. Defaults to INR.
  @IsOptional()
  @IsIn(ALLOWED_CURRENCIES)
  currency?: string;

  // Optional vendor URL the requester pastes (Amazon / Mouser / vendor
  // catalog page). Carries through to the spawned indent item if the line
  // goes to procurement.
  // Validated as a real http(s) link when present; empty/omitted is allowed
  // (ValidateIf skips it) so the field can be cleared. Rejects bare words /
  // protocol-less domains — the value renders as a clickable <a href>.
  @ValidateIf((o) => o.url !== undefined && o.url !== null && o.url !== '')
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Vendor URL must be a valid link starting with http:// or https://' })
  @MaxLength(500)
  url?: string;
}

/**
 * Body shape for POST /bom-lists/:id/items — bulk add.
 *
 * Adding an inventoryItemId that's already in the list updates qty in place
 * (the @@unique([bomListId, inventoryItemId]) constraint drives upsert).
 */
export class AddBomListItemsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => BomListItemInputDto)
  items!: BomListItemInputDto[];
}

/**
 * Body shape for PATCH /bom-lists/:id/items/:itemId — edit qty / notes on
 * one line. `qty` is required; `notes` is optional.
 */
export class UpdateBomListItemDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  qty?: number;

  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  // Per-line loan window override. Same semantics as on input — null
  // (omit) means inherit BomList default. Editor surfaces this only
  // when the row's nature is TEMPORARY.
  @IsOptional()
  @IsInt()
  @Min(1)
  durationValue?: number;

  @IsOptional()
  @IsEnum(DurationUnit)
  durationUnit?: DurationUnit;

  @IsOptional()
  @IsString()
  notes?: string;

  // Procurement-bound fields — surfaced via the out-of-stock expander in
  // the editor modal.
  @IsOptional()
  @IsString()
  purpose?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  estimatedUnitAmount?: number;

  // Currency override for the estimated unit price — same allowed set as
  // on creation. Defaults to INR server-side if omitted.
  @IsOptional()
  @IsIn(ALLOWED_CURRENCIES)
  currency?: string;

  // Optional vendor URL — same field as on item creation, lets the
  // requester paste or update a product page later. Empty string clears it.
  // Validated as a real http(s) link when present; empty/omitted is allowed
  // (ValidateIf skips it) so the field can be cleared. Rejects bare words /
  // protocol-less domains — the value renders as a clickable <a href>.
  @ValidateIf((o) => o.url !== undefined && o.url !== null && o.url !== '')
  @IsUrl({ require_protocol: true, protocols: ['http', 'https'] }, { message: 'Vendor URL must be a valid link starting with http:// or https://' })
  @MaxLength(500)
  url?: string;
}

import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * One vendor-allocation row: how much of an indent line is being bought from a
 * named vendor, at what unit price. `allocatedQty` / `unitPrice` are money &
 * quantity, so they're bounded non-negative. `vendorContact` and `notes` are
 * read by the service for the legacy/manual path but aren't sent by the current
 * UI — declared optional so neither path 400s.
 */
export class AllocationRowDto {
  @IsString()
  indentItemId!: string;

  @IsString()
  @MaxLength(200)
  vendorName!: string;

  @IsNumber()
  @Min(0)
  allocatedQty!: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  unitPrice?: number;

  // Per-vendor GST rate (%). Same value across every row of one (vendor,
  // currency) group — the UI edits it once per vendor. Bounded 0–100. Absent →
  // 0% (no GST). The service applies it to the vendor subtotal at grouping time.
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  gstPercentage?: number;

  // Per-vendor shipping, in the vendor's currency — same value on every row of
  // one (vendor, currency) group, like GST. Added after GST, never taxed.
  @IsOptional()
  @IsNumber()
  @Min(0)
  shippingCost?: number;

  // Mark this row as an ALTERNATIVE vendor option (not part of the committed
  // suggested split). Excluded from totals/gate/orders until the admin selects it.
  @IsOptional()
  @IsBoolean()
  isAlternative?: boolean;

  // Procurement's quote-time ETA estimate for this vendor option (ISO date).
  @IsOptional()
  @IsDateString()
  quotedEtaDate?: string;

  @IsOptional()
  @IsBoolean()
  quotedEtaHasTime?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  unit?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendorContact?: string;

  // Vendor's product page for this allocation. Optional and free-text rather
  // than @IsUrl: procurement pastes half-typed links while quoting, and a
  // strict URL check would reject the whole save over a field nothing depends
  // on. The UI only renders it as a link when it actually parses as http(s).
  @IsOptional()
  @IsString()
  @MaxLength(2048, { message: 'url is too long (max 2048 characters)' })
  url?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/**
 * Body for POST /indents/:id/allocations. Wraps the rows so the handler can
 * take a typed DTO (the route previously pulled the bare array via
 * @Body('allocations'), which the global ValidationPipe couldn't reach into for
 * per-row checks).
 */
export class SaveAllocationsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => AllocationRowDto)
  allocations!: AllocationRowDto[];
}

/** One vendor the admin picked for an item, and how much of the line qty. */
export class VendorPickDto {
  @IsString()
  allocationId!: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0)
  qty!: number;
}

/** Admin's final vendor split for one indent item. */
export class ItemSelectionDto {
  @IsString()
  indentItemId!: string;

  // Optional NEW line quantity — the approver may adjust how many units are
  // ordered at approval (e.g. trim 100 → 60). When present, the QuotationItem +
  // IndentItem qty are updated and the picks must sum to THIS value. Omit to
  // keep the current line qty. Bounded like the create/edit DTOs.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  @Max(100_000)
  qty?: number;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VendorPickDto)
  picks!: VendorPickDto[];
}

/** Body for POST /indents/:id/select-vendors — the admin's chosen split per item. */
export class SelectVendorsDto {
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ItemSelectionDto)
  selections!: ItemSelectionDto[];
}

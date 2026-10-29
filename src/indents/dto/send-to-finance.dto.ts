import { Type } from 'class-transformer';
import { IsArray, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';

/**
 * Per-vendor payment instruction sent to Finance. `currency` is read by the
 * service but not sent by the current UI — kept optional so neither path 400s.
 */
export class FinanceVendorDto {
  @IsString()
  @MaxLength(200)
  vendorName!: string;

  @IsString()
  @MaxLength(60)
  paymentMethod!: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  paymentMethodNotes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;
}

/**
 * Body for POST /indents/:id/send-to-finance. The UI sends per-vendor payment
 * instructions in `vendors[]`; the top-level `paymentMethod` /
 * `paymentMethodNotes` are the legacy single-vendor shape the service still
 * reads, so both are declared (all optional) to keep old and new callers valid.
 */
export class SendToFinanceDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FinanceVendorDto)
  vendors?: FinanceVendorDto[];

  @IsOptional()
  @IsString()
  @MaxLength(60)
  paymentMethod?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  paymentMethodNotes?: string;

  /**
   * Per-item subset send. When present + a STRICT subset of the firm quote's
   * lines, only these allocations are materialised into vendor orders and handed
   * to Finance; the rest stay un-sent ("the rest wait") and the indent is held
   * at AWAITING_PAYMENT until they're sent + settled too. Omitted / empty / all
   * lines = today's "send everything" hand-off, byte-for-byte unchanged.
   */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  allocationIds?: string[];
}

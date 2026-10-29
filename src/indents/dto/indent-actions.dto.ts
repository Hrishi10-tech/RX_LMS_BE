import { IsBoolean, IsDateString, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Indent action bodies that were inline TypeScript annotations on `@Body()` —
 * erased at runtime, so none of them were checked.
 *
 * Faithful translations: same fields, same optionality. The pipe runs with
 * `forbidNonWhitelisted`, so nothing is invented here.
 *
 * Note `allocationIds?: string[] | string`: the UI sends one id or several,
 * and the services already normalise both. Kept as the union rather than
 * tightened to an array, because narrowing it would reject the single-id form
 * that works today.
 */
const NOTE_MAX = 2000;

export class UpdateVendorOrderingDto {
  @IsOptional()
  @IsDateString({}, { message: 'expectedDeliveryDate must be a date.' })
  expectedDeliveryDate?: string;

  @IsOptional()
  @IsBoolean()
  expectedDeliveryHasTime?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  trackingNotes?: string;

  @IsOptional()
  allocationIds?: string[] | string;
}

export class UpdateShipmentDto {
  @IsOptional()
  @IsString()
  stage?: string;

  @IsOptional()
  @IsDateString({}, { message: 'expectedDeliveryDate must be a date.' })
  expectedDeliveryDate?: string | null;

  @IsOptional()
  @IsBoolean()
  expectedDeliveryHasTime?: boolean;
}

export class UpdateEtaDto {
  @IsDateString({}, { message: 'expectedDeliveryDate must be a date.' })
  expectedDeliveryDate!: string;

  @IsOptional()
  @IsBoolean()
  expectedDeliveryHasTime?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  notes?: string;
}

export class ReopenQuotationDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  reason?: string;
}

/** Shared by the payment-settlement routes — same two fields each time. */
export class PaymentNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  transactionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  notes?: string;
}

export class PaymentNoteWithAllocationsDto extends PaymentNoteDto {
  @IsOptional()
  allocationIds?: string[] | string;
}

export class UpdateRefundStatusDto {
  @IsOptional()
  @IsString()
  status?: string;

  @IsOptional()
  @IsDateString({}, { message: 'receivedDate must be a date.' })
  receivedDate?: string;

  // A decimal that travels as a string, matching the column it lands in.
  @IsOptional()
  @IsString()
  receivedAmount?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  transactionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  notes?: string;
}

export class UpdateCustomsDto {
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) documentationNotes?: string;
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) deliveryOrderChaNotes?: string;
  @IsOptional() @IsString() @MaxLength(200) dutyAwb?: string;
  @IsOptional() @IsString() @MaxLength(200) dutyShippingAgent?: string;
  @IsOptional() @IsString() @MaxLength(200) dutyShippingBill?: string;
}

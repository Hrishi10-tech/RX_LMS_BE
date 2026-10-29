import { IsEnum, IsOptional, IsString, IsISO8601, IsArray, ValidateNested, IsNumber, Min, Max, MaxLength, IsBoolean } from 'class-validator';
import { Type } from 'class-transformer';
import { IndentStatus, RefundStatus } from '@prisma/client';

// Upper bound on money fields — mirrors update-refund.dto's AMOUNT_CAP. Without
// it, an absurd refund amount overflows the Decimal(14,2) column and 500s.
const AMOUNT_CAP = 1_000_000_000_000;

export class UserAssignmentDto {
  @IsString()
  indentItemId!: string;
  // How much of the over-allocated qty should be reserved for the original
  // requester. The rest lands in general inventory at receive time.
  @IsNumber()
  @Min(0)
  assignedToUserQty!: number;
}

export class UpdateIndentStatusDto {
  @IsEnum(IndentStatus)
  status!: IndentStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendorName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  vendorContact?: string;

  @IsOptional()
  @IsISO8601()
  expectedDeliveryDate?: string;

  // Whether the expectedDeliveryDate carries a meaningful TIME component
  // (vendor gave a specific slot) or is just a date (default). Stored on
  // the Indent so the frontend can render the right format without
  // guessing from the midnight-UTC pattern.
  @IsOptional()
  @IsBoolean()
  expectedDeliveryHasTime?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  cancellationReason?: string;

  // Set by procurement at Finalise time when vendor allocations sum to less
  // than the requested qty for one or more items. The requester gets notified
  // with this explanation + the actual purchasing quantity.
  @IsOptional()
  @IsString()
  partialPurchaseReason?: string;

  // Set by procurement at Finalise time when vendor allocations sum to MORE
  // than the requested qty (over-buy to fill general stock). Each entry tells
  // the backend how much of the over-allocated qty is reserved for the
  // original requester; the rest goes into general inventory at receive time.
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => UserAssignmentDto)
  userAssignments?: UserAssignmentDto[];

  // ============== Cancel-a-paid-indent recovery fields ==============
  // When procurement cancels an indent that's already been paid, the
  // CancelIndentModal collects one of four outcomes:
  //   1. retryPayment=true                                 → re-queue to AWAITING_PAYMENT
  //   2. status=CANCELLED + refundStatus=PENDING + dates   → cancel + chase refund
  //   3. status=CANCELLED + refundStatus=RECEIVED + amts   → cancel, refund already in hand
  //   4. status=CANCELLED + refundStatus=WRITE_OFF + notes → cancel, no recovery expected
  //   5. reorderWithRefund=true + refundStatus            → reopen to re-quote + chase refund
  // Service-layer validates the combinations (DTO can't express conditional
  // required fields cleanly).

  // True → override the destination to AWAITING_PAYMENT (only valid from
  // PAYMENT_DONE). Clears paid* fields so finance gets a fresh form.
  @IsOptional()
  @IsBoolean()
  retryPayment?: boolean;

  // True → keep the original payment in place and reopen the indent to
  // QUOTATION_IN_PROGRESS so procurement can re-order (same vendor or a new
  // one) while the original payment's refund is chased in parallel. Only
  // valid from a paid state; requires a refund outcome like a cancel does.
  @IsOptional()
  @IsBoolean()
  reorderWithRefund?: boolean;

  @IsOptional()
  @IsEnum(RefundStatus)
  refundStatus?: RefundStatus;

  @IsOptional()
  @IsISO8601()
  refundExpectedDate?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `refundExpectedAmount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  refundExpectedAmount?: number;

  @IsOptional()
  @IsISO8601()
  refundReceivedDate?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `refundReceivedAmount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  refundReceivedAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  refundTransactionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  refundNotes?: string;
}

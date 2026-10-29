import { IsEnum, IsOptional, IsString, IsISO8601, IsNumber, Min, Max, MaxLength } from 'class-validator';
import { RefundStatus } from '@prisma/client';

// Same Decimal(14,2) ceiling as the indent's grandTotal column. Without
// the cap, a stray paste of "1e15" or similar overflows the column at
// INSERT time and 500s.
const AMOUNT_CAP = 1_000_000_000_000;

/**
 * Payload for `PATCH /indents/:id/refund` — used to move the refund of a
 * cancelled paid indent forward (PENDING → RECEIVED / WRITE_OFF / DISPUTED,
 * or DISPUTED → RECEIVED / WRITE_OFF, etc).
 *
 * Conditional rules enforced in the service layer because DTOs can't
 * express "required when status===X":
 *   - status=RECEIVED needs refundReceivedAmount (positive) + date
 *   - status=DISPUTED needs refundNotes
 *   - status=WRITE_OFF needs refundNotes
 */
export class UpdateRefundDto {
  @IsEnum(RefundStatus)
  status!: RefundStatus;

  @IsOptional()
  @IsISO8601()
  receivedDate?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `receivedAmount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  receivedAmount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  transactionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;
}

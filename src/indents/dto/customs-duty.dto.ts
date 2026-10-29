import { IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

// Upper bound on money fields — mirrors update-refund.dto's AMOUNT_CAP. Without
// it an absurd value (1e15) overflows the Decimal(14,2) column and 500s at INSERT.
const AMOUNT_CAP = 1_000_000_000_000;

/**
 * Body for POST /indents/:id/customs-duty — record a customs / clearance
 * charge against an international (or internal-transfer) indent. `amount` is
 * money, so it's bounded non-negative; `kind` is whitelisted to the two
 * charge categories the service understands.
 */
export class AddCustomsDutyDto {
  @IsIn(['INTERNAL', 'INTERNATIONAL'], {
    message: 'kind must be INTERNAL or INTERNATIONAL',
  })
  kind!: 'INTERNAL' | 'INTERNATIONAL';

  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `amount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

/**
 * Body for PATCH /indents/:id/customs-duty/:payId — edit an existing charge.
 * Every field is optional (a save may touch only the amount, only the
 * currency, etc.), but amount stays non-negative when present.
 */
export class UpdateCustomsDutyDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `amount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

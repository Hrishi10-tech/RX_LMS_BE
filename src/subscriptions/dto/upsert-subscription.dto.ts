import { IsDateString, IsEnum, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, IsUrl, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { SubscriptionStatus } from '@prisma/client';

// Money cap — stops an absurd value overflowing the Decimal column (500).
const AMOUNT_CAP = 1_000_000_000_000;

// The url is rendered as a clickable link, so only http(s) with an explicit
// scheme — a `javascript:` or `data:` value would run in whoever clicks it.
// Blank (or null) is still allowed so the field can be cleared; the service
// stores it as null. Anything else that is not blank is validated, including
// non-strings, which @IsString rejects.
const urlIsSet = (o: { url?: unknown }) =>
  o.url !== undefined && o.url !== null && !(typeof o.url === 'string' && o.url.trim() === '');

export class CreateSubscriptionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(160)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  // Current cycle's expiry. Required because the reminder cron needs a
  // value to compare against — we can't usefully track a sub without it.
  @IsDateString()
  expiryDate!: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(AMOUNT_CAP, { message: `amount cannot exceed ${AMOUNT_CAP.toLocaleString('en-IN')}` })
  amount?: number;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  currency?: string;

  // Cycle length — used to auto-roll expiryDate on Mark-Paid. Optional.
  @IsOptional()
  @IsInt()
  @Min(1)
  renewalIntervalDays?: number;

  // Allow seeding a subscription directly as PAID (e.g. someone enters
  // an already-renewed sub mid-cycle). Defaults to UNPAID at the DB.
  @IsOptional()
  @IsEnum(SubscriptionStatus)
  status?: SubscriptionStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @ValidateIf(urlIsSet)
  @IsString()
  @MaxLength(500)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true }, { message: 'url must be an http:// or https:// link' })
  url?: string;
}

export class UpdateSubscriptionDto {
  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  vendor?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsDateString()
  expiryDate?: string;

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
  @IsInt()
  @Min(1)
  renewalIntervalDays?: number;

  @IsOptional()
  @IsEnum(SubscriptionStatus)
  status?: SubscriptionStatus;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @ValidateIf(urlIsSet)
  @IsString()
  @MaxLength(500)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true }, { message: 'url must be an http:// or https:// link' })
  url?: string;
}

export class MarkPaidDto {
  // Optional invoice / transaction id. Stamped on the row so the audit
  // trail is auditable.
  @IsOptional()
  @IsString()
  @MaxLength(120)
  reference?: string;

  // Override the new expiry date instead of auto-rolling by
  // renewalIntervalDays. Useful when finance pays for a multi-year
  // renewal or moves the cycle by a few days.
  @IsOptional()
  @IsDateString()
  newExpiryDate?: string;
}

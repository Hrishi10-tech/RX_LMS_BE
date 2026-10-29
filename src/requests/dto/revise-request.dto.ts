import { IsInt, IsEnum, IsNumber, IsOptional, IsUUID, Min } from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

/**
 * Creator-facing partial edit of a not-yet-issued component request
 * (PENDING/APPROVED). Every field is optional — the requester only sends
 * what changed from the "My Component Requests" edit modal. Item +
 * department are intentionally NOT editable here (locked to the original
 * request); responsible persons aren't editable either. See
 * `RequestsService.reviseRequest`.
 */
export class ReviseRequestDto {
  // New ABSOLUTE quantity (the modal pre-fills the current value, the user
  // edits it to whatever total they want). Stock-guarded server-side just
  // like create.
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qtyRequested can have at most 2 decimals' })
  @Min(0.01, { message: 'qtyRequested must be more than 0' })
  qtyRequested?: number;

  // null = clear the project link (the "Others / general lab use" choice).
  // @IsOptional() skips validation for both undefined and null, so a null
  // passes through to clear the FK while a real value is UUID-checked.
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  @IsOptional()
  // Whole days/weeks/months: the column is an integer, and 1.5 reached the
  // database and failed there as a 500.
  @IsInt({ message: 'durationValue must be a whole number' })
  @Min(0, { message: 'durationValue cannot be negative' })
  durationValue?: number;

  @IsOptional()
  @IsEnum(DurationUnit)
  durationUnit?: DurationUnit;
}

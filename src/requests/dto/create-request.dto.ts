import { IsInt, IsEnum, IsNumber, IsOptional, IsUUID, IsArray, ArrayMaxSize, Max, Min } from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

const QTY_CAP = 10_000_000;
const DURATION_CAP = 100_000;

export class CreateRequestDto {
  @IsUUID()
  inventoryItemId!: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qtyRequested can have at most 2 decimals' })
  @Min(0.01, { message: 'qtyRequested must be more than 0' })
  @Max(QTY_CAP, { message: `qtyRequested cannot exceed ${QTY_CAP.toLocaleString('en-IN')}` })
  qtyRequested!: number;

  // Optional: omitted/null when the request is not tied to a specific project (e.g. general lab use).
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsEnum(Nature)
  nature!: Nature;

  // Whole days/weeks/months: the column is an integer, and 1.5 reached the
  // database and failed there as a 500.
  @IsInt({ message: 'durationValue must be a whole number' })
  @Min(0, { message: 'durationValue cannot be negative' })
  @Max(DURATION_CAP, { message: `durationValue cannot exceed ${DURATION_CAP.toLocaleString('en-IN')}` })
  durationValue!: number;

  @IsEnum(DurationUnit)
  durationUnit!: DurationUnit;

  @IsUUID()
  departmentId!: string;

  @IsArray()
  @ArrayMaxSize(50, { message: 'Too many responsible persons (max 50).' })
  @IsUUID('4', { each: true })
  responsiblePersonIds!: string[];
}

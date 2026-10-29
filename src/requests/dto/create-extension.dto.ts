import { IsEnum, IsNumber, IsString, Max, MaxLength, Min } from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

const DURATION_CAP = 100_000;

export class CreateExtensionDto {
  @IsEnum(Nature)
  newNature!: Nature;

  @IsNumber()
  @Min(1, { message: 'newDurationValue must be at least 1' })
  @Max(DURATION_CAP, { message: `newDurationValue cannot exceed ${DURATION_CAP.toLocaleString('en-IN')}` })
  newDurationValue!: number;

  @IsEnum(DurationUnit)
  newDurationUnit!: DurationUnit;

  @IsString()
  @MaxLength(1000)
  reason!: string;
}

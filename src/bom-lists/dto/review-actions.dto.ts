import { IsNumber, IsOptional, IsString, IsNotEmpty, Min, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { ReviewerEditsDto } from './approve-bom.dto';

/**
 * Review-stage bodies that were inline TypeScript annotations on `@Body()` —
 * erased at runtime, so nothing validated them. Faithful translations: same
 * fields, same optionality.
 *
 * `reviewerEdits` is validated as a ReviewerEditsDto. It used to be an open
 * `@IsObject()` on the belief that the service checked the contents — it did
 * not, so a reviewer could send qty 0 or a negative qty / price, and a
 * negative custom line pulled the BOM's total under the CEO threshold.
 */
const NOTE_MAX = 2000;

export class ApproveBomStageDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  notes?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ReviewerEditsDto)
  reviewerEdits?: ReviewerEditsDto;
}

export class RejectBomDto {
  @IsString()
  @IsNotEmpty({ message: 'A rejection needs a reason — the requester sees it.' })
  @MaxLength(NOTE_MAX)
  reason!: string;
}

export class ReturnForRevisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  note?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ReviewerEditsDto)
  reviewerEdits?: ReviewerEditsDto;
}

export class ReturnRoutedForRevisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  note?: string;
}

export class ReRaiseRequestDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qty can have at most 2 decimals' })
  @Min(0.01, { message: 'qty must be more than 0' })
  qty?: number;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  reason?: string;
}

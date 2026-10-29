import { ArrayNotEmpty, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Return-flow bodies that were inline TypeScript annotations on `@Body()` —
 * erased at runtime, so nothing validated them. Faithful translations: same
 * fields, same optionality. `reason` and `condition` are free text the
 * requester types; capped so a note cannot be used as unbounded storage,
 * matching the cap on every other note field in this app.
 */
const NOTE_MAX = 1000;

export class BulkInitiateReturnDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Select at least one item to return.' })
  @IsString({ each: true })
  ids!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  condition?: string;
}

export class InitiateReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  condition?: string;
}

export class CancelReturnDto {
  @IsOptional()
  @IsString()
  @MaxLength(NOTE_MAX)
  reason?: string;
}

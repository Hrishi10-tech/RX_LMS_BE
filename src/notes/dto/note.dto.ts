import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/** Trim, and collapse an all-whitespace string to null so "  " is not a title. */
const trimToNull = ({ value }: { value: unknown }) => {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  return t === '' ? null : t;
};

/**
 * Caps exist so one note cannot become an accidental file upload. 200 for a
 * title is generous for a line; 100k for the body is about 25 pages of text,
 * far past anything typed by hand and well under a payload worth worrying about.
 */
export class CreateNoteDto {
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'A title can be at most 200 characters.' })
  @Transform(trimToNull)
  title?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(100_000, { message: 'That note is too long — keep it under 100,000 characters.' })
  body?: string;

  @IsOptional()
  @IsBoolean()
  pinned?: boolean;
}

export class UpdateNoteDto extends CreateNoteDto {}

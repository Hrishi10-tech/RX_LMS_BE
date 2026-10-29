import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/**
 * Body shape for `PATCH /vendor-forms/:id` — the optional label shown in the
 * documents slip's Name column.
 *
 * Only the name is editable. The file itself, its size and who uploaded it are
 * the record of what happened and are not rewritable; replacing a document
 * means uploading the new one and deleting the old, which leaves a truthful
 * upload date on each.
 *
 * Trimmed before validation, and a blank string becomes null rather than "" so
 * the column renders its em dash instead of an invisible empty cell — clearing
 * a name has to be possible, and has to look the same as never setting one.
 */
export class UpdateVendorFormDto {
  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'A document name can be at most 120 characters.' })
  @Transform(({ value }) => {
    if (typeof value !== 'string') return value;
    const t = value.trim();
    return t === '' ? null : t;
  })
  notes?: string | null;
}

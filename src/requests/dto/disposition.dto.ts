import { IsArray, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

// The five terminal dispositions a permanently-issued component can end up in.
// Shared by the single and bulk endpoints so the whitelist can't drift.
const DISPOSITIONS = ['EMBEDDED', 'CONSUMED', 'DAMAGED', 'DISPOSED', 'LONG_TERM_LOAN'] as const;
type Disposition = (typeof DISPOSITIONS)[number];

/**
 * Body for PATCH /requests/:id/disposition — record what physically became of
 * an issued component. `disposition` is whitelisted to the legal set; `notes`
 * is optional context, capped.
 */
export class UpdateDispositionDto {
  @IsIn(DISPOSITIONS as unknown as string[], {
    message: `disposition must be one of ${DISPOSITIONS.join(', ')}`,
  })
  disposition!: Disposition;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

/**
 * Body for POST /requests/bulk-disposition — apply one disposition to many
 * issued requests at once. Same whitelist as the single endpoint.
 */
export class BulkDispositionDto {
  @IsArray()
  @IsString({ each: true })
  ids!: string[];

  @IsIn(DISPOSITIONS as unknown as string[], {
    message: `disposition must be one of ${DISPOSITIONS.join(', ')}`,
  })
  disposition!: Disposition;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}

import { IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/**
 * Body shape for POST /bom-lists/:id/items/review — per-line approve/reject.
 *
 * The reviewer ticks a subset of rows (catalog `items` and/or `customItems`)
 * and approves or rejects just those. `reason` is required when decision is
 * REJECT (the service enforces this + the creator sees it on their copy);
 * it's ignored on APPROVE. At least one id across the two arrays must be
 * present — the service rejects an empty selection.
 */
export class ReviewBomLinesDto {
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  itemIds?: string[];

  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  customItemIds?: string[];

  @IsIn(['APPROVE', 'REJECT'])
  decision!: 'APPROVE' | 'REJECT';

  // Required on REJECT (service-enforced — keeps the conditional in one place
  // and matches the reject() reason gate). Ignored on APPROVE.
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

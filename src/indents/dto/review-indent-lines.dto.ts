import { IsArray, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/**
 * Body shape for POST /indents/:id/items/review — per-line approve/reject of a
 * spawned procurement indent's lines, mirroring the BOM per-line review
 * (ReviewBomLinesDto). The approver ticks a subset of the indent's `items` in
 * the BOM slip and approves or rejects just those.
 *
 * `reason` is required when decision is REJECT (service-enforced — the
 * requester sees it on the bounced line); it's ignored on APPROVE. At least
 * one id must be present — the service rejects an empty selection.
 */
export class ReviewIndentLinesDto {
  @IsArray()
  @IsUUID('all', { each: true })
  itemIds!: string[];

  @IsIn(['APPROVE', 'REJECT'])
  decision!: 'APPROVE' | 'REJECT';

  // Required on REJECT (service-enforced — keeps the conditional in one place
  // and matches the reject reason gate on tech/CEO approval). Ignored on APPROVE.
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

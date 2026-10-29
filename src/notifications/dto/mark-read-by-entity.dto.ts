import { IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';

/**
 * Input for POST /notifications/read-by-entity — marks every unread
 * notification the caller has for ONE related entity (an indent, an inventory
 * item, …) as read in a single query. Used when a user acts on the thing a
 * notification was about (e.g. raising the component request an "indent
 * received — claim your share" card prompted), so the whole cluster of
 * duplicate / sibling-typed cards for that entity clears at once instead of
 * leaving stale "go claim it" notifications behind.
 *
 * Bounded to MaxLength(64) to mirror the relatedEntityId / relatedEntityType
 * caps on the write path — keeps the filter index-friendly and rejects junk.
 */
export class MarkReadByEntityDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  relatedEntityId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  relatedEntityType?: string;
}

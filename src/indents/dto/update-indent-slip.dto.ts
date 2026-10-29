import { IsArray, IsBoolean, IsOptional, IsString, IsUUID, ValidateNested, ArrayMinSize } from 'class-validator';
import { Type } from 'class-transformer';

import { CreateIndentItemDto } from './create-indent-item.dto';

/**
 * One line on a re-submitted request slip.
 *
 * Identical to a create line, plus an optional `id`: the edit form is the raise
 * form pre-filled from `GET /indents/:id`, so every line it already knows about
 * comes back carrying its `IndentItem.id`, and a line the requester just added
 * comes back with no `id` at all. That is how the service tells "update this
 * one" from "insert this one".
 *
 * The `id` MUST be declared even though the service could infer intent another
 * way: `main.ts` sets `forbidNonWhitelisted: true`, so an undeclared property
 * is a hard 400 rather than a silently-ignored field. Two live bugs in this
 * codebase were exactly that (`routeAs` on receive-indent,
 * `durationValue`/`durationUnit` on UpdateRequestDto) — if you add a field to
 * the edit form, declare it here.
 */
export class UpdateIndentSlipItemDto extends CreateIndentItemDto {
  @IsOptional()
  @IsUUID()
  id?: string;
}

/**
 * Body for `PATCH /indents/:id/slip` — the requester re-submitting their own
 * request slip.
 *
 * Distinct from `PATCH /indents/:id`, which patches individual lines by id and
 * refuses ids it doesn't already know. This one replaces the slip wholesale: lines may be
 * added, edited AND removed in a single save, along with the header fields the
 * requester chose (project, emergency justification, accountable people).
 *
 * `departmentId`, `currency` and `grandTotal` are deliberately NOT accepted,
 * and the edit form does not send them (`handleSaveSlip` forwards only the five
 * fields below, even though the shared IndentForm produces all eight):
 *   - departmentId would let a requester move an indent between departments
 *     after raising it, dodging the scope check `createInTx` applies.
 *   - currency and grandTotal are derived server-side from the lines
 *     (`rollupTotals`), so a client figure can never disagree with the sum of
 *     what is actually on the indent.
 * Because `forbidNonWhitelisted` is on, a future client that DID send them
 * would get a 400 naming the field rather than having it silently ignored —
 * which is the behaviour we want here: it says "this endpoint does not let you
 * change that" instead of accepting the request and doing something else.
 */
export class UpdateIndentSlipDto {
  // Null / omitted means "not tied to a specific project" (the form's
  // "General / Others" option maps to null).
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsOptional()
  @IsBoolean()
  emergency?: boolean;

  @IsOptional()
  @IsString()
  emergencyReason?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  @ArrayMinSize(1, { message: 'At least one responsible person is required.' })
  responsiblePersonIds?: string[];

  @IsArray()
  @ArrayMinSize(1, { message: 'An indent must have at least one item.' })
  @ValidateNested({ each: true })
  @Type(() => UpdateIndentSlipItemDto)
  items!: UpdateIndentSlipItemDto[];
}

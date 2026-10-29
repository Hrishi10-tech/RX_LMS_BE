import { ArrayMaxSize, ArrayNotEmpty, IsArray, IsOptional, IsUUID, ValidateIf } from 'class-validator';

/**
 * Body for `POST /indents/payments/assign` — Finance handing a batch of
 * indents to an Associate Finance user to pay.
 *
 * `main.ts` sets `forbidNonWhitelisted: true`, so any field the UI sends that
 * isn't declared here is a hard 400. That's the failure that broke `routeAs`
 * on receive-indent and `durationValue`/`durationUnit` on UpdateRequestDto.
 */
export class AssignPaymentsDto {
  @IsArray()
  @ArrayNotEmpty({ message: 'Select at least one indent to assign.' })
  @ArrayMaxSize(200, { message: 'Assign at most 200 indents at a time.' })
  @IsUUID('4', { each: true })
  indentIds!: string[];

  /**
   * The Associate Finance user to assign to. Explicitly `null` to unassign —
   * which is why this is `ValidateIf` rather than plain `@IsOptional`: a null
   * has to be accepted as a real instruction ("take these back"), not merely
   * tolerated as a missing field.
   */
  @ValidateIf((o) => o.assigneeId !== null && o.assigneeId !== undefined)
  @IsUUID()
  @IsOptional()
  assigneeId?: string | null;
}

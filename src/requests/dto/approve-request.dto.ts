import { IsNumber, IsOptional, Min } from 'class-validator';

/**
 * Approver-facing body for `PATCH /requests/:id/approve`.
 *
 * Empty on an ordinary approval. `qtyRequested` is sent only when the manager
 * or admin is signing off a DIFFERENT number from the one that was asked for
 * — "you asked for 100, you are getting 40, approved" — which until now meant
 * rejecting the request and asking the person to raise it again.
 *
 * Absolute, not a delta, matching ReviseRequestDto: the modal pre-fills the
 * current figure and the approver edits it to the total they are approving.
 */
export class ApproveRequestDto {
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'qtyRequested can have at most 2 decimals' })
  @Min(0.01, { message: 'qtyRequested must be more than 0' })
  qtyRequested?: number;
}

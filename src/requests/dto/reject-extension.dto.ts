import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/**
 * Body for `PATCH /extensions/:id/reject` — an approver declining a loan
 * extension.
 *
 * A reason is REQUIRED, unlike on approve. The borrower asked for more time and
 * is being told no; without a reason the only thing that reaches them is a
 * status flip, which is how the verbal-decision-plus-stuck-row situation arose
 * in the first place. It matches `rejectQuotation`, which also insists on one.
 *
 * The reason is NOT written to `ExtensionRequest.reason` — that column holds the
 * BORROWER's justification for asking, and overwriting it would destroy their
 * own words. It goes to the ApprovalHistory entry (the canonical audit trail)
 * and into the notification the borrower receives, the same way
 * `initiateReturn` keeps a return reason out of `dispositionNotes`.
 */
export class RejectExtensionDto {
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsNotEmpty({ message: 'A reason is required when declining an extension.' })
  @MaxLength(1000)
  reason!: string;
}

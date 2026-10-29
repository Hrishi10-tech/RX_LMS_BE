import { IsBoolean, IsNumber, IsOptional, Min } from 'class-validator';

/**
 * Body for PATCH /requests/:id/issue. Both fields are optional: one caller
 * issues the full outstanding qty with no body at all, another passes an
 * explicit partial `qtyToIssue` plus whether to auto-raise a backorder for the
 * shortfall. `qtyToIssue` is a count, so it's bounded ≥ 0.
 */
export class IssueRequestDto {
  @IsOptional()
  // Two places, as stored: 0.005 rounded to 0.01 in the database while stock
  // moved by 0.005, so the issue record and the shelf disagreed.
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  qtyToIssue?: number;

  @IsOptional()
  @IsBoolean()
  autoRaiseBackorder?: boolean;
}

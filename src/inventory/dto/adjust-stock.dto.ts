import { IsNumber, IsString, IsNotEmpty, IsOptional, IsUUID, Max, Min, MaxLength } from 'class-validator';

// Bound the signed delta so a fat-fingered / abusive adjustment can't overflow
// the Decimal(14,2) stock column. Symmetric because the delta may be negative.
const QTY_DELTA_CAP = 100_000_000;

/**
 * Body for POST /inventory/:id/adjust — a manual stock correction.
 * `quantityChange` is a SIGNED delta (negative = remove stock), so it is
 * deliberately NOT bounded ≥ 0, only bounded in magnitude. `reason` is required
 * (every manual adjustment must be justified for the audit trail) and capped so
 * it can't be abused as unbounded text.
 */
export class AdjustStockDto {
  @IsNumber()
  @Min(-QTY_DELTA_CAP, { message: 'quantityChange magnitude is unrealistically large' })
  @Max(QTY_DELTA_CAP, { message: 'quantityChange magnitude is unrealistically large' })
  quantityChange!: number;

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  /**
   * A removal taken out of this project's allotment instead of the unallotted
   * pool — the clerk names which project gave the parts up, in the same
   * window (owner, 4 Nov). Ignored when adding stock.
   */
  @IsOptional()
  @IsUUID()
  fromProjectId?: string;
}

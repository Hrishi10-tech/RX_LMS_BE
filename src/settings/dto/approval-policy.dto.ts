import { IsBoolean, IsNumber, IsOptional, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Body for `PATCH /settings/approval-policy`.
 *
 * Both fields optional so the toggle and the amount can be changed
 * independently — flipping the lane on should not require restating the bar.
 */
export class UpdateApprovalPolicyDto {
  @IsOptional()
  @IsBoolean()
  ceoApprovalRequired?: boolean;

  /**
   * Zero IS allowed, and means what it says: the CEO signs off on every
   * indent, whatever it costs.
   *
   * This used to be @Min(1) on the argument that nobody sets that on purpose
   * and that ₹1 achieves the same thing. Both parts were wrong. It is a policy
   * an owner may well want during a spending freeze or an audit, and ₹1 is not
   * the same rule — it is a rule with an arbitrary gap under it that happens to
   * be too small to matter today. A bar the business is told it can set to
   * anything should not have a hole at the bottom.
   *
   * "No CEO gate at all" is `ceoApprovalRequired: false`, a separate switch —
   * so 0 is not ambiguous with off.
   *
   * The ceiling stays: a slipped digit — a stray trailing zero on ₹50,000 —
   * must not quietly switch CEO approval off for everything by putting the bar
   * above any indent the company will ever raise.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'The threshold must be an amount, e.g. 50000 or 50000.50.' })
  @Min(0, { message: 'The threshold cannot be negative. Use 0 to send every indent to the CEO.' })
  @Max(100_000_000, { message: 'The threshold cannot be more than ₹10,00,00,000.' })
  ceoApprovalThreshold?: number;
}

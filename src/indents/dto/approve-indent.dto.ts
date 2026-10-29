import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Shared body for the two indent approval gates:
 *   PATCH /indents/:id/tech-approve   (dept ADMIN)
 *   PATCH /indents/:id/ceo-approve    (SUPER_ADMIN, ≥ ₹20k)
 *
 * `decision` drives a state machine, so it's whitelisted to the three legal
 * transitions — APPROVED, REJECTED, and PENDING (the latter is how the UI
 * revokes a prior approval). `reason` is required by the service on REJECT
 * (the requester sees it on the bounced indent) and ignored otherwise; capped
 * so a rejection note can't be weaponised as unbounded text.
 */
export class ApproveIndentDto {
  @IsIn(['APPROVED', 'REJECTED', 'PENDING'], {
    message: 'decision must be APPROVED, REJECTED, or PENDING',
  })
  decision!: 'APPROVED' | 'REJECTED' | 'PENDING';

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;

  /**
   * Tech approval only, and only in a MANAGER_OPTIONAL department.
   *
   * There the manager is expected to sign first but does not hold the admin
   * up: if they have not signed, the first call is refused and the UI asks the
   * admin to confirm. Sending this back with `true` is that confirmation, and
   * the bypass is recorded against the admin's name with the manager told it
   * happened.
   *
   * Ignored in a MANAGER_REQUIRED department, where there is nothing to
   * bypass — the admin's approval is refused outright until the manager has
   * signed, and passing `true` does not change that. Ignored on the CEO gate.
   *
   * This read the other way round until 2026-10-16, describing REQUIRED as the
   * bypassable mode and OPTIONAL as the one that ignores the flag — the
   * behaviour from before the two modes were renamed. Measured against the
   * running app: a REQUIRED department answers 400 "requires the manager to
   * approve first" whether or not the flag is sent, and records no bypass.
   * See indent-approval-mode.ts, which is the authority on this.
   */
  @IsOptional()
  @IsBoolean()
  bypassManagerApproval?: boolean;
}

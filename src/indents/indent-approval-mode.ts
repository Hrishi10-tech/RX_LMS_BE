/**
 * Is the manager's signature REQUIRED on an indent, or merely expected?
 *
 * The department admin signs either way — that half is never in question.
 * What differs per department is the manager's half, which is why the setting
 * (`Department.indentApprovalMode`) reads as Optional or Required rather than
 * as a choice between two signatories.
 *
 *   MANAGER_OPTIONAL — the manager is expected to sign first, and the indent
 *     sits in their queue, but the admin is not held up by them. An admin who
 *     signs before the manager is WARNED, may go ahead, and the bypass is
 *     recorded against their name with the manager told it happened. The
 *     manager signing alone does not finish the indent: the admin still signs.
 *
 *   MANAGER_REQUIRED — the manager signs FIRST, full stop. The admin's
 *     approval is refused until they have. The only way past is the automatic
 *     skip when the requester has no manager at all, which exists so an indent
 *     cannot deadlock on a signature nobody can give.
 *
 * So the admin's signature completes an indent in both modes. The question the
 * toggle answers is whether the manager's is mandatory before it.
 *
 * Deliberately framework-free: no Nest decorators, no Prisma client, no
 * imports at all beyond the enum shapes. NestJS 12 is ESM-only, so anything
 * that reaches for `@nestjs/common` cannot be `require`d by Jest and the unit
 * tests silently stop covering it. Pure functions over plain values stay
 * testable under both runners.
 */

/** Mirrors Prisma's `ApprovalStatus` without importing the client. */
export type ApprovalStatusLike = 'PENDING' | 'APPROVED' | 'REJECTED';

/** Mirrors Prisma's `IndentApprovalMode`. */
export type IndentApprovalModeLike = 'MANAGER_OPTIONAL' | 'MANAGER_REQUIRED';

export interface ApprovalStages {
  mode: IndentApprovalModeLike;
  /** The manager stage. `PENDING` while nobody has decided. */
  managerStatus: ApprovalStatusLike;
  /** The department admin's tech approval. */
  techStatus: ApprovalStatusLike;
  /**
   * True when the manager stage was passed over because the requester has no
   * manager at all — nobody could have signed it. See `anyManagerCoversUser`.
   */
  managerSkipped: boolean;
  /**
   * True when an admin deliberately went ahead without the manager, having
   * been warned. Only reachable in MANAGER_OPTIONAL — a REQUIRED department
   * refuses the approval outright rather than offering a way past it.
   *
   * Distinct from `managerSkipped` on purpose: one says the signature was
   * impossible, the other says it was possible and somebody chose to proceed
   * regardless. Only the second needs a name against it.
   */
  managerBypassed: boolean;
}

/**
 * Does the manager stage still stand in the way of the ADMIN acting?
 *
 * Satisfied three ways: signed, impossible to sign, or deliberately bypassed.
 * The bypass only ever gets set in MANAGER_OPTIONAL, so in a REQUIRED
 * department this reduces to "signed, or there is nobody to sign".
 */
function managerStageSatisfied(stages: ApprovalStages): boolean {
  return stages.managerStatus === 'APPROVED' || stages.managerSkipped || stages.managerBypassed;
}

/**
 * Has the department-level sign-off been completed?
 *
 * CEO approval is a separate lane and is NOT considered here — it applies
 * above a value threshold regardless of which mode the department is in, and
 * the caller ands it in afterwards.
 */
export function departmentApprovalComplete(stages: ApprovalStages): boolean {
  const techOk = stages.techStatus === 'APPROVED';

  // The admin's signature is what completes an indent, in BOTH modes. Where
  // the manager is optional that is the whole test: a manager who signs has
  // endorsed it, not concluded it, and the indent waits for the admin either
  // way. (A manager signing alone used to complete it here. It does not.)
  if (stages.mode === 'MANAGER_OPTIONAL') return techOk;

  // Required: the manager's signature as well, and first. `managerStageSatisfied`
  // also admits the automatic skip, which is the one thing that is allowed to
  // stand in for a manager who does not exist.
  return managerStageSatisfied(stages) && techOk;
}

/**
 * What should happen when the department admin tries to tech-approve?
 *
 *   ok      — nothing in the way, sign it.
 *   confirm — the manager has not signed yet. Warn, and let the admin go
 *             ahead if they choose to. `message` is shown verbatim.
 *   block   — genuinely nothing to approve.
 */
export type TechApprovalGate =
  | { kind: 'ok' }
  | { kind: 'confirm'; message: string }
  | { kind: 'block'; message: string };

export function techApprovalGate(stages: ApprovalStages): TechApprovalGate {
  // A manager's rejection is not something to confirm past — the indent is
  // dead and goes back to the requester. Checked before the mode, because a
  // rejection means the same thing in either.
  if (stages.managerStatus === 'REJECTED') {
    return {
      kind: 'block',
      message: 'The manager has already turned this indent down, so there is nothing left to tech-approve.',
    };
  }
  if (managerStageSatisfied(stages)) return { kind: 'ok' };

  // Required: a wall, not a warning. The department has said the manager signs
  // first and there is no way past it from here — the only thing that moves
  // this on is the manager signing, or the automatic skip deciding there is
  // nobody to wait for.
  if (stages.mode === 'MANAGER_REQUIRED') {
    return {
      kind: 'block',
      message:
        'This department requires the manager to approve first, and they have not yet. '
        + 'The indent is with them — it can be tech-approved once they have signed.',
    };
  }

  // Optional: an expectation, not a wall. Warn, name what is being skipped,
  // and let the admin get on with it — a rule nobody can override just gets
  // worked around outside the system, where nothing records it at all.
  return {
    kind: 'confirm',
    message:
      'This department expects the manager to approve first, and they have not yet. '
      + 'You can go ahead anyway — it will be recorded as approved without manager sign-off, '
      + 'and the manager will be told.',
  };
}

/**
 * Is the manager stage still waiting on somebody?
 *
 * Drives the manager's queue and the badge count: an indent is only in a
 * manager's in-tray while this is true.
 */
export function managerSignatureOutstanding(stages: ApprovalStages): boolean {
  if (stages.managerSkipped || stages.managerBypassed) return false;
  if (stages.managerStatus !== 'PENDING') return false;
  // Where the manager is optional, the admin's tech approval has already
  // closed the matter — the indent has moved on and must not linger in a
  // manager's queue asking for a signature that would change nothing.
  if (stages.mode === 'MANAGER_OPTIONAL' && stages.techStatus === 'APPROVED') return false;
  return true;
}

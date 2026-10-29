import { IsIn, IsOptional, IsString } from 'class-validator';

/**
 * Body for POST /users/:id/demote. `role` is whitelisted to the rungs the
 * service demotes to: MANAGER and USER on the staff ladder, plus
 * ASSOCIATE_FINANCE, which is the undo for a Finance promotion rather than a
 * step down the same ladder. `reassignToManagerId` is only sent on a
 * MANAGER→USER demotion (to move the demoted manager's reports to a
 * replacement); it's optional so the no-reassign variant — and the
 * leave-reports-unassigned case — still validate.
 */
export class DemoteUserDto {
  @IsIn(['MANAGER', 'USER', 'ASSOCIATE_FINANCE'], { message: 'role must be MANAGER, USER or ASSOCIATE_FINANCE' })
  role!: 'MANAGER' | 'USER' | 'ASSOCIATE_FINANCE';

  @IsOptional()
  @IsString()
  reassignToManagerId?: string;
}

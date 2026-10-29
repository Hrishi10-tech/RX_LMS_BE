import { IsIn } from 'class-validator';

/**
 * Body for POST /users/:id/promote. `role` is the target rung and is
 * whitelisted to the only two values the service accepts (MANAGER, ADMIN) —
 * promoting straight to SUPER_ADMIN is not a thing, and an arbitrary string
 * here used to fall through to a service-layer check. Validating the privilege
 * target at the edge keeps a malformed/forged role from ever reaching the
 * promotion logic.
 */
export class PromoteUserDto {
  @IsIn(['MANAGER', 'ADMIN', 'FINANCE'], { message: 'role must be MANAGER, ADMIN or FINANCE' })
  role!: 'MANAGER' | 'ADMIN' | 'FINANCE';
}

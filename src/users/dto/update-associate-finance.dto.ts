import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsOptional, IsString, MinLength, Matches } from 'class-validator';

/**
 * The writable surface of an Associate Finance account, for the page Finance
 * manages them from.
 *
 * Deliberately much smaller than UpdateUserDto: no role, no department, no
 * admin rights, no lab, no view-only. The global ValidationPipe runs with
 * `forbidNonWhitelisted`, so anything not declared here is a hard 400 rather
 * than a field that is quietly ignored — which is exactly the failure that once
 * let an admin "reset" a password and get a 200 for a no-op.
 */
export class UpdateAssociateFinanceDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsEmail()
  email?: string;

  // Same bar as CreateUserDto and the login password-reset, so a credential
  // issued from this page can't be weaker than one issued anywhere else.
  @IsOptional()
  @IsString()
  @MinLength(8)
  @Matches(/(?=.*[A-Za-z])(?=.*\d)/, {
    message: 'Password must contain at least one letter and one number.',
  })
  // Surrounding whitespace is stripped BEFORE the rules below run.
  //
  // A leading space typed or pasted into the password box gets hashed with
  // everything else, and from then on it is part of the password — invisibly.
  // This happened in v1: an account was created with a stray leading space,
  // the person was told their password, and every attempt failed until
  // somebody worked out they had to type a space first. Nothing in the UI can
  // show them that, because a password field renders dots.
  //
  // Trimming here and not in the service keeps it in one place for every
  // caller, and doing it before @MinLength means the length check measures the
  // real password rather than counting the accident.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  password?: string;

  /** false retires the login (and ends its sessions), true brings it back. */
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

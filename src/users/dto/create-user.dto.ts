import { Transform } from 'class-transformer';
import { IsBoolean, IsEmail, IsEnum, IsOptional, IsString, MinLength, Matches, IsArray, IsUUID } from 'class-validator';
import { UserRole } from '@prisma/client';

export class CreateUserDto {
  @IsEmail()
  email!: string;

  // Min 8 chars with at least one letter and one digit — same rule the login
  // password-reset enforces, so weak/default passwords can't be set at create.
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
  password!: string;

  @IsString()
  name!: string;

  @IsEnum(UserRole)
  role!: UserRole;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  adminDepartmentIds?: string[];

  @IsOptional()
  @IsUUID()
  managerId?: string;

  // Everyone the new person reports to (see UpdateUserDto.managerIds).
  @IsOptional()
  @IsArray()
  @IsUUID('all', { each: true })
  managerIds?: string[];

  // Physical room the person works in (an AssetLocation id). Optional, and
  // clearable by sending null. Deliberately NOT derived from departmentId —
  // see the User.labId note in schema.prisma.
  @IsOptional()
  @IsUUID()
  labId?: string | null;

  // Read-only account — refuses every write, API-wide. Used for shared
  // lab-terminal logins; see ViewOnlyInterceptor.
  @IsOptional()
  @IsBoolean()
  isViewOnly?: boolean;

  // Subset of `adminDepartmentIds` that must NOT cover their sub-departments.
  // Inheritance is the default (that is what nesting is taken to mean), so
  // this is the opt-out list rather than an opt-in one.
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  pinnedDepartmentIds?: string[];
}

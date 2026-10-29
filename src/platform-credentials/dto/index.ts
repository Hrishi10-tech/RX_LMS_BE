import {
  IsString,
  MinLength,
  IsOptional,
  IsArray,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class SetupVaultDto {
  @IsString()
  @MinLength(8)
  masterPassword: string;
}

export class UnlockVaultDto {
  @IsString()
  masterPassword: string;
}

export class CreateCredentialDto {
  @IsString()
  masterPassword: string;

  @IsString()
  platform: string;

  @IsString()
  loginId: string;

  @IsString()
  password: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateCredentialDto {
  @IsString()
  masterPassword: string;

  @IsOptional()
  @IsString()
  platform?: string;

  @IsOptional()
  @IsString()
  loginId?: string;

  @IsOptional()
  @IsString()
  password?: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class DeleteCredentialDto {
  @IsString()
  masterPassword: string;
}

class ImportEntry {
  @IsString()
  platform: string;

  @IsString()
  loginId: string;

  @IsString()
  password: string;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class ImportCredentialsDto {
  @IsString()
  masterPassword: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImportEntry)
  entries: ImportEntry[];
}

export class ChangeMasterPasswordDto {
  @IsString()
  oldPassword: string;

  @IsString()
  @MinLength(8)
  newPassword: string;
}

export class RequestOtpDto {
  @IsString()
  email: string;
}

export class ResetWithOtpDto {
  @IsString()
  email: string;

  @IsString()
  otp: string;

  @IsString()
  @MinLength(8)
  newPassword: string;
}

/**
 * Bodies for the two vault routes that were typed inline.
 *
 * A TypeScript annotation on `@Body()` is erased at compile time, so
 * ValidationPipe has no class to check and the handler receives whatever was
 * posted. `POST /platform-credentials/match` therefore reached
 * `bcrypt.compare(undefined, hash)` on an empty body and answered 500 —
 * `Error: data and hash arguments required` — while its sibling `unlock`,
 * which takes `UnlockVaultDto`, correctly answered 400. `reset-email` was
 * quieter and worse: `resetEmail: undefined` is "leave this field alone" to
 * Prisma, so it changed nothing and replied "Vault reset email updated".
 */
export class MatchCredentialsDto {
  @IsString()
  masterPassword: string;

  // Optional so the pay modal can ask with nothing selected and get an empty
  // result, which is what the service already does with `|| []`.
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  vendorNames?: string[];
}

export class SetResetEmailDto {
  @IsString()
  email: string;
}

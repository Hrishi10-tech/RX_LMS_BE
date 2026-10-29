import { Transform } from 'class-transformer';
import { IsString, MinLength, Matches } from 'class-validator';

export class ResetPasswordDto {
  // The raw token from the emailed reset link (?token=…).
  @IsString()
  @MinLength(1)
  token!: string;

  // New login password. Rule mirrors the ResetPasswordPage frontend exactly:
  // at least 8 chars, containing at least one letter and one digit.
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
}

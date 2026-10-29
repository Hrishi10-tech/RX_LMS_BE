import { IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * What the browser sends when something broke.
 *
 * A real DTO class, not an inline type: the body comes from a client, and an
 * inline TypeScript annotation is erased at runtime so ValidationPipe would
 * have nothing to check it against.
 *
 * No request payloads, no query strings — they are where the passwords and
 * the personal data are, and this table is read by whoever is on support.
 */
export class ReportClientErrorDto {
  @IsString()
  @MaxLength(500)
  message!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  detail?: string;

  /** The page it happened on. Path only — the client strips the query. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  path?: string;
}

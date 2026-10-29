import { IsOptional, IsString } from 'class-validator';

/**
 * Logout body. Was an inline TypeScript annotation, which is erased at
 * runtime — so the one field it declares was never checked to be a string.
 *
 * Optional because a logout with no body is legitimate: the access token in
 * the Authorization header is enough to revoke the session. The refresh token
 * is sent so it can be revoked too, when the client still holds one.
 */
export class LogoutDto {
  @IsOptional()
  @IsString()
  refreshToken?: string;
}

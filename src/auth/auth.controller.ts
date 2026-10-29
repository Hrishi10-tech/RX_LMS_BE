import { Controller, Post, Body, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { AuthService } from './auth.service';
import { LoginDto, RefreshDto, ForgotPasswordDto, ResetPasswordDto } from './dto';
import { Public } from '../common/decorators';
import { limitFor } from '../common/config/throttle';
import { LogoutDto } from './dto/logout.dto';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  /**
   * Authenticates user and generates tokens.
   * Per-IP rate limit: 30 attempts / minute. Still slow enough to make brute-force
   * impractical (1M passwords ≈ 23 days from one IP, longer with bcrypt cost),
   * but high enough that legitimate shared-IP scenarios (NAT, dev environments
   * where multiple tabs/users hit the same backend) don't trip it.
   */
  @Public() // the only way to GET a token
  @Post('login')
  @Throttle({ default: { limit: limitFor(30), ttl: 60_000 } })
  async login(@Body() loginDto: LoginDto) {
    return this.authService.login(loginDto);
  }

  /**
   * Generates a new access token from a refresh token. Also rotates the refresh
   * token — the response includes a fresh refreshToken that supersedes the one
   * passed in. Higher budget than login because legitimate clients refresh
   * proactively as access tokens age out (every 15 min); a busy app may refresh
   * once per minute or more.
   */
  @Public() // exchanges a refresh token; the token IS the credential
  @Post('refresh')
  @Throttle({ default: { limit: limitFor(60), ttl: 60_000 } })
  async refresh(@Body() refreshDto: RefreshDto) {
    return this.authService.refresh(refreshDto);
  }

  /**
   * Step 1 of the login password reset: request a reset link by email. Always
   * responds 201 { ok: true } regardless of whether the email exists (no user
   * enumeration). Tightly rate-limited to blunt email-bombing / probing.
   */
  @Public() // by definition reachable without a session
  @Post('forgot-password')
  @Throttle({ default: { limit: limitFor(5), ttl: 60_000 } })
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  /**
   * Step 2: consume the emailed token and set a new password. Fails with 400 if
   * the token is unknown, already used, or expired.
   */
  @Public() // carries its own single-use token
  @Post('reset-password')
  @Throttle({ default: { limit: limitFor(10), ttl: 60_000 } })
  async resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto.token, dto.password);
  }

  /**
   * Logout invalidates the current access token (until its 15-min ttl) and
   * the supplied refresh token. After this call, both tokens fail with 401.
   */
  // Public on purpose. Behind the auth guard, logging out after 15+ idle
  // minutes — access token expired — was refused before the refresh token in
  // the body could be revoked, so the 7-day session stayed usable after
  // "Log out". Revoking needs only possession of the token being revoked; the
  // access token, when still valid, is read from the header and revoked too.
  @Public()
  @Post('logout')
  async logout(@Req() req: any, @Body() body: LogoutDto = {}) {
    const claims = await this.authService.accessClaimsFromHeader(req?.headers?.authorization);
    return this.authService.logout(claims?.jti, claims?.exp, body.refreshToken);
  }
}

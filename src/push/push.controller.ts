import { Body, Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../common/guards';
import { CurrentUser, Public } from '../common/decorators';
import { PushService } from './push.service';
import { RegisterFcmTokenDto, SubscribePushDto, UnregisterFcmTokenDto, UnsubscribePushDto } from './dto';

@Controller('push')
export class PushController {
  constructor(private readonly push: PushService) {}

  /**
   * The VAPID public key the browser needs to subscribe. PUBLIC by design — it
   * is not a secret (it's handed to every client), and the frontend reads it
   * before it has decided whether to prompt for permission.
   *
   * `enabled: false` (empty key) is the documented signal that the server has
   * no VAPID config, so the frontend skips the whole push path instead of
   * failing a subscribe call.
   */
  @Public() // the VAPID PUBLIC key — it is public by construction
  @Get('public-key')
  getPublicKey() {
    return { data: { publicKey: this.push.getPublicKey(), enabled: this.push.isEnabled() } };
  }

  @Post('subscribe')
  @UseGuards(JwtAuthGuard)
  subscribe(@CurrentUser() user: any, @Body() dto: SubscribePushDto, @Req() req: any) {
    return this.push.subscribe(user.id, { endpoint: dto.endpoint, keys: dto.keys }, req?.headers?.['user-agent']);
  }

  @Post('unsubscribe')
  @UseGuards(JwtAuthGuard)
  unsubscribe(@CurrentUser() user: any, @Body() dto: UnsubscribePushDto) {
    return this.push.unsubscribe(user.id, dto.endpoint);
  }

  /** Phone app: register (or move to this user) an FCM registration token. */
  @Post('fcm/register')
  @UseGuards(JwtAuthGuard)
  registerFcm(@CurrentUser() user: any, @Body() dto: RegisterFcmTokenDto) {
    return this.push.registerFcmToken(user.id, dto.token, dto.platform);
  }

  /** Phone app: forget this install's token (call before/at logout). */
  @Post('fcm/unregister')
  @UseGuards(JwtAuthGuard)
  @HttpCode(200)
  unregisterFcm(@CurrentUser() user: any, @Body() dto: UnregisterFcmTokenDto) {
    return this.push.unregisterFcmToken(user.id, dto.token);
  }
}

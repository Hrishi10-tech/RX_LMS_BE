import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { CurrentUser } from '../common/decorators';
import { TakeoverService } from './takeover.service';

/**
 * A deactivated person's open work, offered to whoever can carry it on (see
 * takeover.util). Any signed-in person: the service decides who was offered what.
 */
@Controller('takeovers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class TakeoverController {
  constructor(private readonly takeovers: TakeoverService) {}

  @Get('mine')
  mine(@CurrentUser() user: any) {
    return this.takeovers.listMine(user);
  }

  // Procurement / Inventory, once nobody else can take it: hand it to anyone active.
  @Post(':kind/:id/assign')
  assign(@CurrentUser() user: any, @Param('kind') kind: string, @Param('id') id: string, @Body() body: { userId?: string }) {
    return this.takeovers.assign(user, kind.toUpperCase(), id, String(body?.userId ?? ''));
  }

  // Same team, only while nothing has moved; a reason is required.
  @Post(':kind/:id/cancel')
  cancel(@CurrentUser() user: any, @Param('kind') kind: string, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.takeovers.cancel(user, kind.toUpperCase(), id, String(body?.reason ?? ''));
  }

  @Post(':kind/:id')
  take(@CurrentUser() user: any, @Param('kind') kind: string, @Param('id') id: string) {
    return this.takeovers.takeOver(user, kind.toUpperCase(), id);
  }
}

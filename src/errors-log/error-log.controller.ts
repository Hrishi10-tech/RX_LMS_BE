import { Body, Controller, Get, Param, Patch, Query, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { limitFor } from '../common/config/throttle';
import { ErrorLogService } from './error-log.service';
import { ReportClientErrorDto } from './dto';

@Controller('errors')
@UseGuards(JwtAuthGuard, RolesGuard)
export class ErrorLogController {
  constructor(private readonly service: ErrorLogService) {}

  /**
   * The browser reporting a failure it hit.
   *
   * Open to every signed-in role on purpose: the whole point is to hear about
   * breakage from whoever ran into it, and the roles most likely to hit an
   * unusual path are the ordinary ones.
   *
   * Throttled hard. A component failing inside a render loop could otherwise
   * post thousands of times a minute from one tab; the fingerprint upsert
   * collapses them into one row either way, but the requests themselves still
   * cost. The client also de-duplicates before sending.
   */
  @Throttle({ short: { limit: limitFor(10), ttl: 60_000 }, default: { limit: limitFor(20), ttl: 60_000 } })
  @Patch('client')
  async reportClient(
    @CurrentUser() user: any,
    @Body() dto: ReportClientErrorDto,
    @Req() req: Request,
  ) {
    await this.service.record({
      source: 'client',
      message: dto.message,
      detail: dto.detail,
      path: dto.path,
      userId: user?.id ?? null,
      userAgent: req.headers['user-agent'],
    });
    // Nothing useful to say back, and the client does not wait for it.
    return { recorded: true };
  }

  @Get()
  @Roles(UserRole.SUPER_ADMIN)
  list(@Query('take') take?: string, @Query('onlyOpen') onlyOpen?: string) {
    return this.service.list({
      take: take ? Number(take) : undefined,
      onlyOpen: onlyOpen === 'true',
    });
  }

  @Patch(':id/resolve')
  @Roles(UserRole.SUPER_ADMIN)
  resolve(@Param('id') id: string) {
    return this.service.resolve(id);
  }
}

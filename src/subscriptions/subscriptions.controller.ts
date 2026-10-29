import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { SubscriptionStatus, UserRole } from '@prisma/client';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { CurrentUser, Roles } from '../common/decorators';
import { SubscriptionsService } from './subscriptions.service';
import { CreateSubscriptionDto, UpdateSubscriptionDto, MarkPaidDto } from './dto';
import { parseTake } from '../common/utils/page-size.util';

/**
 * Subscriptions are intentionally FINANCE-only (plus SUPER_ADMIN for
 * org-wide override). ASSOCIATE_FINANCE is deliberately excluded — the
 * subscription ledger is the finance head's book, not the assistant's.
 *
 * If the requirements ever change to let Associate Finance see (but not
 * edit) subscriptions, add UserRole.ASSOCIATE_FINANCE to the @Roles on
 * GET routes only — write/markPaid/remove stay finance-only.
 */
@Controller('subscriptions')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.FINANCE, UserRole.SUPER_ADMIN)
export class SubscriptionsController {
  constructor(private readonly subs: SubscriptionsService) {}

  @Get()
  findAll(
    @Query('status') status?: SubscriptionStatus,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
    @Query('search') search?: string,
  ) {
    return this.subs.findAll({
      status,
      take: parseTake(take),
      skip: skip ? parseInt(skip, 10) : undefined,
      search,
    });
  }

  // Dashboard tile — UNPAID rows expiring soon / overdue, as two integers.
  // MUST be declared before the `:id` route so the literal path isn't
  // captured as an id param.
  @Get('expiry-summary')
  expirySummary() {
    return this.subs.expirySummary();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.subs.findOne(id);
  }

  @Post()
  create(@CurrentUser() user: any, @Body() dto: CreateSubscriptionDto) {
    return this.subs.create(user, dto);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateSubscriptionDto) {
    return this.subs.update(id, dto);
  }

  /**
   * Mark-Paid is its own POST (rather than a status field on PATCH) so the
   * audit log stays readable — "user X paid sub Y on date Z" is one
   * dedicated action rather than a generic edit, and we get the auto
   * expiry-roll + flag reset for free.
   */
  @Post(':id/mark-paid')
  markPaid(@CurrentUser() user: any, @Param('id') id: string, @Body() dto: MarkPaidDto) {
    return this.subs.markPaid(user, id, dto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.subs.remove(id);
  }
}

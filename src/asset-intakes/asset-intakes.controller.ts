import { Body, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { AssetIntakesService } from './asset-intakes.service';
import { ReceiveAssetIntakeDto } from './dto/receive-asset-intake.dto';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles } from '../common/decorators';
import { CurrentUser } from '../common/decorators';

/**
 * The asset-intake queue: capital items inventory routed to Finance from a
 * received indent.
 *
 * Roles are the fixed-asset write set (SUPER_ADMIN / ADMIN / INVENTORY /
 * FINANCE) plus ASSOCIATE_FINANCE. Registering an intake IS a fixed-asset
 * create, so the write set is the right baseline; AF is added because this
 * queue is theirs by design (see AssetIntakeModal's own doc comment) even
 * though `/fixed-assets` currently treats AF as read-only. Every role that can
 * see the "Receive from inventory" button on the Fixed Assets page can
 * therefore use it, rather than getting a 403 from a button the UI offered.
 *
 * Separation of duties IS enforced in the service: whoever routed a line to
 * Finance cannot be the user who registers it, so no single person can both
 * declare that capital goods arrived and put them on the register. Both sides
 * are still recorded (`routedById` / `receivedById`) for the audit trail.
 * `ASSET_INTAKE_ALLOW_SELF_REGISTER=true` relaxes the rule for a lab where one
 * person genuinely does both jobs.
 */
@Controller('asset-intakes')
@UseGuards(JwtAuthGuard, RolesGuard)
export class AssetIntakesController {
  constructor(private readonly service: AssetIntakesService) {}

  /**
   * Static path declared BEFORE any `:id` route so `count` can't be swallowed
   * as an id — the same shadowing trap that `@Get(':id/export')` and friends
   * are ordered around elsewhere.
   */
  @Get('count')
  @Roles(
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.INVENTORY,
    UserRole.FINANCE,
    UserRole.ASSOCIATE_FINANCE,
  )
  count(@CurrentUser() user: any) {
    return this.service.pendingCount(user);
  }

  @Get()
  @Roles(
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.INVENTORY,
    UserRole.FINANCE,
    UserRole.ASSOCIATE_FINANCE,
  )
  list(@CurrentUser() user: any) {
    return this.service.listPending(user);
  }

  @Post(':id/receive')
  @Roles(
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.INVENTORY,
    UserRole.FINANCE,
    UserRole.ASSOCIATE_FINANCE,
  )
  receive(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body() body: ReceiveAssetIntakeDto,
  ) {
    return this.service.receive(user, id, body);
  }
}

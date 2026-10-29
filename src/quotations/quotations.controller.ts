import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { QuotationService } from './quotation.service';
import { CurrentUser } from '../common/decorators';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { UserRole } from '@prisma/client';

@Controller('quotations')
@UseGuards(AuthGuard('jwt'), RolesGuard)
export class QuotationsController {
  constructor(private quotationService: QuotationService) {}

  // Admin/CEO rejecting a firm quote (sends back to procurement, doesn't kill
  // the indent). Reason is required.
  @Post(':id/reject')
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN)
  rejectQuotation(
    @CurrentUser() user: any,
    @Param('id') id: string,
    @Body('reason') reason: string,
  ) {
    return this.quotationService.rejectQuotation(user, id, reason);
  }
}

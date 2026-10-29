import { Module } from '@nestjs/common';
import { IndentsService } from './indents.service';
import { IndentQueryService } from './indent-query.service';
import { IndentItemsService } from './indent-items.service';
import { IndentApprovalService } from './indent-approval.service';
import { IndentsController } from './indents.controller';
import { NotificationsModule } from '../notifications';
import { VendorsModule } from '../vendors';
import { QuotationsModule } from '../quotations/quotations.module';

@Module({
  imports: [NotificationsModule, VendorsModule, QuotationsModule],
  controllers: [IndentsController],
  providers: [IndentsService, IndentQueryService, IndentItemsService, IndentApprovalService],
  exports: [IndentsService, IndentQueryService],
})
export class IndentsModule {}

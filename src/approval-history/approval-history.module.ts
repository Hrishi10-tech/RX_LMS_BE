import { Module, Global } from '@nestjs/common';
import { ApprovalHistoryService } from './approval-history.service';

@Global()
@Module({
  providers: [ApprovalHistoryService],
  exports: [ApprovalHistoryService],
})
export class ApprovalHistoryModule {}

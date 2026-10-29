import { Module, Global } from '@nestjs/common';
import { BomFulfillmentService } from './bom-fulfillment.service';

/**
 * @Global so the fulfilment hooks (inventory receive, request issue, back-order
 * claim, indent terminal transition) can inject BomFulfillmentService without
 * each module importing this one — and without forming the import cycle that
 * pulling BomListsModule into those modules would create. The service itself
 * depends only on other @Global providers (Prisma / Notifications /
 * ApprovalHistory), so no imports are needed here.
 */
@Global()
@Module({
  providers: [BomFulfillmentService],
  exports: [BomFulfillmentService],
})
export class BomFulfillmentModule {}

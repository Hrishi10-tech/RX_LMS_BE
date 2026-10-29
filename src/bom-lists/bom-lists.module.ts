import { Module } from '@nestjs/common';
import { BomListsService } from './bom-lists.service';
import { BomListsController } from './bom-lists.controller';
import { RequestsModule } from '../requests';
import { IndentsModule } from '../indents/indents.module';

@Module({
  // Imports:
  //  - RequestsModule: spawns one ComponentRequest per in-stock line via
  //    requestsService.createInTx() so the existing approval/notification
  //    /audit logic gets reused.
  //  - IndentsModule: bundles out-of-stock + custom lines into ONE Indent
  //    via indentsService.create() so procurement gets a consolidated
  //    purchase request (with the same CEO threshold + Tech approval
  //    gates as a hand-raised indent).
  imports: [RequestsModule, IndentsModule],
  controllers: [BomListsController],
  providers: [BomListsService],
  exports: [BomListsService],
})
export class BomListsModule {}

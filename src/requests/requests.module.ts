import { Module } from '@nestjs/common';
import { RequestsService } from './requests.service';
import { RequestReturnService } from './request-return.service';
import { RequestExtensionService } from './request-extension.service';
import { RequestsController, ExtensionsController } from './requests.controller';
import { InventoryModule } from '../inventory';
import { CommunicationModule } from '../communication/communication.module';

@Module({
  // CommunicationModule exposes the socket gateway so RequestExtensionService can
  // push a live "returns updated" nudge to inventory on extension approval.
  imports: [InventoryModule, CommunicationModule],
  controllers: [RequestsController, ExtensionsController],
  providers: [RequestsService, RequestReturnService, RequestExtensionService],
  exports: [RequestsService],
})
export class RequestsModule {}

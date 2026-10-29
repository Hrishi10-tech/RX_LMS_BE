import { Module, Global } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { NotificationsController } from './notifications.controller';
import { CommunicationModule } from '../communication/communication.module';

@Global()
@Module({
  // CommunicationModule exports the gateway that owns the Socket.IO server, so
  // NotificationsService can push a new notification to the recipient's live
  // sockets (in-app badge + desktop popup). CommunicationModule has no
  // dependency on NotificationsService, so this import introduces no cycle.
  imports: [CommunicationModule],
  controllers: [NotificationsController],
  providers: [NotificationsService],
  exports: [NotificationsService],
})
export class NotificationsModule {}

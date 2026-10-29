import { Global, Module } from '@nestjs/common';
import { PushService } from './push.service';
import { PushController } from './push.controller';

// @Global so NotificationsService can inject PushService without
// NotificationsModule importing this one. PushService depends only on Prisma
// (which is itself global), so there is no cycle in either direction.
@Global()
@Module({
  controllers: [PushController],
  providers: [PushService],
  exports: [PushService],
})
export class PushModule {}

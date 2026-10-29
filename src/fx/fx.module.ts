import { Module } from '@nestjs/common';
import { FxService } from './fx.service';
import { FxController } from './fx.controller';

// PrismaService is @Global, and ScheduleModule.forRoot() is registered by
// CronJobsModule (its DiscoveryService scan picks up @Cron in any provider),
// so this module just wires the FX service + controller.
@Module({
  controllers: [FxController],
  providers: [FxService],
  exports: [FxService],
})
export class FxModule {}

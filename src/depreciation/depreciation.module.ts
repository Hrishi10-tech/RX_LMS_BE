import { Module } from '@nestjs/common';
import { DepreciationController } from './depreciation.controller';
import { DepreciationService } from './depreciation.service';
import { NotificationsModule } from '../notifications/notifications.module';

/**
 * Depreciation feature module.
 *
 * Exports `DepreciationService` so the FixedAssets module can call
 * `getDefaultsPayloadForCategory` at asset creation time — auto-filling
 * useful-life / method / salvage from the category defaults so Finance
 * doesn't have to type them per asset.
 *
 * The monthly cron lives in CronJobsModule (not here) — same pattern
 * as the other cron services (maintenance reminders, subscription
 * reminders) so all scheduled jobs are colocated for visibility.
 */
@Module({
  // NotificationsModule so a change to the on/off switch can tell the other
  // finance users. Both Finance and Associate Finance can flip it, so whoever
  // didn't flip it needs to hear about it — otherwise a colleague finds the
  // charge missing and has no idea why.
  imports: [NotificationsModule],
  controllers: [DepreciationController],
  providers: [DepreciationService],
  exports: [DepreciationService],
})
export class DepreciationModule {}

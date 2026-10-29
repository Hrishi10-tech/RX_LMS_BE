import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { OverdueCheckerService } from './overdue-checker.service';
import { IndentAgingCheckerService } from './indent-aging-checker.service';
import { OffsiteBackupService } from './offsite-backup.service';
import { SubscriptionReminderService } from './subscription-reminder.service';
import { AssetMaintenanceReminderService } from './asset-maintenance-reminder.service';
import { DepreciationPosterService } from './depreciation-poster.service';
import { NotificationRetentionService } from './notification-retention.service';
import { NotificationsModule } from '../notifications';
import { ApprovalHistoryModule } from '../approval-history';
import { DatabaseManagerModule } from '../database/database-manager.module';
import { DepreciationModule } from '../depreciation/depreciation.module';

@Module({
  imports: [
    ScheduleModule.forRoot(),
    NotificationsModule,
    ApprovalHistoryModule,
    // BackupConfigService lives here — the hourly cron pulls it in to
    // run the same backup → upload pipeline the manual button uses.
    DatabaseManagerModule,
    // DepreciationService lives here — the monthly cron pulls it in
    // so the same engine handles cron-driven posting and manual
    // "Post depreciation now" clicks from Finance.
    DepreciationModule,
  ],
  providers: [
    OverdueCheckerService,
    IndentAgingCheckerService,
    OffsiteBackupService,
    SubscriptionReminderService,
    AssetMaintenanceReminderService,
    DepreciationPosterService,
    NotificationRetentionService,
  ],
})
export class CronJobsModule {}

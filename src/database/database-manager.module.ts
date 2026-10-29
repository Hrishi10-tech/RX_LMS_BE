import { Module } from '@nestjs/common';
import { DatabaseManagerService } from './database-manager.service';
import { DatabaseManagerController } from './database-manager.controller';
import { BackupConfigService } from './backup-config.service';
import { BackupAlertService } from './backup-alert.service';
import { PrismaClient } from '@prisma/client';
import { DepreciationModule } from '../depreciation/depreciation.module';

@Module({
  // DepreciationModule so a restore can re-seed the category depreciation
  // defaults it just truncated — see restoreFromBackup.
  imports: [DepreciationModule],
  controllers: [DatabaseManagerController],
  // IntegrationsModule is @Global() so VaultCryptoService + GithubBackupService
  // + S3BackupService are auto-available to BackupConfigService — no extra
  // import here.
  providers: [DatabaseManagerService, BackupConfigService, BackupAlertService, PrismaClient],
  exports: [DatabaseManagerService, BackupConfigService, BackupAlertService],
})
export class DatabaseManagerModule {}

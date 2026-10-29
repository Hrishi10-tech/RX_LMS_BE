import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { BackupConfigService } from '../database/backup-config.service';
import { BackupAlertService } from '../database/backup-alert.service';

/**
 * The hourly off-site tick.
 *
 * Sends to whichever destinations are due — S3 every hour, GitHub once a day
 * (see CADENCE in backup-alert-policy) — then runs the staleness watchdog.
 * With nothing due it costs one row read.
 *
 * Failures are recorded and alerted per destination inside runBackup, so a
 * failed upload here is never just a log line: the super admins are told.
 */
@Injectable()
export class OffsiteBackupService {
  private readonly logger = new Logger(OffsiteBackupService.name);

  constructor(
    private backupConfig: BackupConfigService,
    private alerts: BackupAlertService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async hourlyBackup() {
    try {
      await this.runOnce();
    } finally {
      // The watchdog runs whether or not the backup did. The early returns in
      // runOnce — credentials half-cleared, a destination set back to NONE —
      // used to log at DEBUG and stop, every hour, telling nobody. Checking
      // the age of the last SUCCESS afterwards catches all of them at once,
      // without each path having to remember to raise its own alarm.
      await this.alerts.checkStaleness().catch((e) =>
        this.logger.warn(`Backup staleness check failed: ${e?.message || e}`));
    }
  }

  private async runOnce() {
    // runBackup decides what is due — S3 every tick, GitHub once a day — and
    // reads one row and returns when nothing is. The per-destination
    // credential checks that used to live here, each ending in a silent
    // DEBUG-level return, are gone: a destination without credentials is
    // simply not active, and the watchdog below reports one that is switched
    // on but cannot run.
    try {
      const { results, filename, sizeBytes } = await this.backupConfig.runBackup('cron:hourly', 'due');
      for (const r of results) {
        if (r.ok) {
          this.logger.log(
            `Hourly backup → ${r.destination} OK (${filename}, ${sizeBytes} bytes` +
            (r.retentionDeleted ? `, retention deleted ${r.retentionDeleted}` : '') + ')',
          );
        }
        // Failures are already recorded and alerted per destination inside
        // runBackup; logging them again here would only double the noise.
      }
    } catch (e: any) {
      // Only reached if the archive itself could not be built — which is
      // also already recorded against every due destination.
      this.logger.error(`Hourly backup failed: ${e?.message || e}`);
    }
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DepreciationService } from '../depreciation/depreciation.service';

/**
 * Monthly depreciation cron.
 *
 * Fires on the 1st of every month at 02:00 server-time and closes the
 * month that just ended. Posting is idempotent at the entry level
 * (unique on (assetId, periodEnd)), so:
 *   - A missed run can be made up by Finance hitting "Post depreciation
 *     now" — the catch-up loop walks every missing month forward.
 *   - A repeat run is a clean no-op.
 *
 * Why 02:00 not midnight: gives the daily backup cron headroom to
 * finish and avoids competing for IO at the absolute peak of the
 * "first of month" log-rotation window.
 */
@Injectable()
export class DepreciationPosterService {
  private readonly logger = new Logger(DepreciationPosterService.name);

  constructor(private readonly depreciationService: DepreciationService) {}

  // Cron expression: minute 0, hour 2, day-of-month 1, every month.
  // Reads literally as "02:00 on the 1st of every month."
  @Cron('0 2 1 * *', { name: 'monthly-depreciation-posting' })
  async runMonthlyClose() {
    this.logger.log('Monthly depreciation cron firing…');
    try {
      // No `asOf` argument → service defaults to "yesterday's month",
      // which on the 1st is the month that just closed.
      const result = await this.depreciationService.postPeriod();
      if (result.disabled) {
        // `postPeriod` owns the on/off switch so every caller is gated by the
        // same check. Said out loud here because otherwise a disabled month
        // looks identical to a month with nothing to post.
        this.logger.log(
          `Depreciation close skipped for ${result.period}: posting is turned off in settings.`,
        );
        return;
      }
      this.logger.log(
        `Depreciation close: ${result.entriesPosted} entries posted ` +
        `for ${result.period}. ` +
        `${result.assetsAtSalvage} already at salvage, ${result.errored} errored.`,
      );
    } catch (e: any) {
      // Failures are persisted as logger.error — Finance can re-trigger
      // from the UI ("Post depreciation now") to retry; the catch-up
      // loop fills in whatever was missed.
      this.logger.error(`Monthly depreciation failed: ${e?.message || e}`);
    }
  }
}

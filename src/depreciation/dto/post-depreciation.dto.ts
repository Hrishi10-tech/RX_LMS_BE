import { IsDateString, IsOptional } from 'class-validator';

/**
 * Body of POST /depreciation/post — Finance's "Post depreciation now" button.
 *
 * `asOf` is intentionally optional. When omitted the service defaults to the
 * previous month's last day (the same anchor the 1st-of-month cron uses), so
 * the manual button and the cron close the same period without the caller
 * having to do date math. Pass an explicit date only when backfilling an
 * older missed month.
 */
export class PostDepreciationDto {
  @IsOptional()
  @IsDateString()
  asOf?: string;
}

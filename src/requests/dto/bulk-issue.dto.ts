import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * One line in a bulk-issue batch: which request, optionally how much to issue
 * now, and whether to auto-raise a backorder for any shortfall. Mirrors the
 * single-issue body, per request.
 */
export class BulkIssueItemDto {
  @IsString()
  requestId!: string;

  @IsOptional()
  // Two places, as stored: 0.005 rounded to 0.01 in the database while stock
  // moved by 0.005, so the issue record and the shelf disagreed.
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  qtyToIssue?: number;

  @IsOptional()
  @IsBoolean()
  autoRaiseBackorder?: boolean;
}

/**
 * Body for POST /requests/bulk-issue — issue many requests in one go (the BOM
 * batch-issue drawer).
 */
export class BulkIssueDto {
  @IsArray()
  @ArrayMaxSize(100, { message: 'Cannot issue more than 100 requests in one batch.' })
  @ValidateNested({ each: true })
  @Type(() => BulkIssueItemDto)
  items!: BulkIssueItemDto[];
}

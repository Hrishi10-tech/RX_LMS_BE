import { IsBoolean, IsIn, IsOptional, IsString, IsNotEmpty } from 'class-validator';

/**
 * Backup-configuration bodies. These were inline TypeScript annotations on
 * `@Body()`, erased at runtime, and the handlers read straight through them
 * with `body?.enabled` / `body?.key` — i.e. written in the knowledge that the
 * body might be anything at all.
 *
 * These are Super Admin routes that configure where the database gets backed
 * up to. A malformed destination here does not throw; it silently reconfigures
 * the backup target, which is the kind of thing nobody notices until a restore
 * is needed.
 */
/**
 * The two destinations that can actually hold a backup. NONE is a value of
 * the old single-destination column and means nothing per destination, so it
 * is not accepted here.
 */
const OFFSITE = ['S3', 'GITHUB'] as const;
const OFFSITE_MSG = `destination must be one of: ${OFFSITE.join(', ')}`;

/** Switch ONE destination on or off. They are independent now. */
export class ToggleBackupEnabledDto {
  @IsIn(OFFSITE, { message: OFFSITE_MSG })
  destination!: 'S3' | 'GITHUB';

  @IsBoolean()
  enabled!: boolean;
}

export class RestoreOffsiteBackupDto {
  @IsString()
  @IsNotEmpty({ message: 'key is required — it names the backup to restore.' })
  key!: string;

  /**
   * Which destination the key lives in. Required whenever both are switched
   * on — the same filename can exist in both, and guessing would restore from
   * the wrong copy. Optional when only one is active.
   */
  @IsOptional()
  @IsIn(OFFSITE, { message: OFFSITE_MSG })
  destination?: 'S3' | 'GITHUB';
}

export class SaveGithubConfigDto {
  @IsString()
  token!: string;

  @IsString()
  repo!: string;

  @IsOptional()
  @IsString()
  branch?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class SaveS3ConfigDto {
  @IsString()
  accessKeyId!: string;

  @IsString()
  secretAccessKey!: string;

  @IsString()
  bucket!: string;

  @IsString()
  region!: string;

  @IsOptional()
  @IsString()
  prefix?: string;

  @IsOptional()
  @IsString()
  endpoint?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

/**
 * `confirm` is the typed-phrase guard on a destructive action, so it stays
 * optional here exactly as it was: the service compares it and refuses, and
 * moving that refusal into validation would change the message the user sees.
 */
export class WipeTestDataDto {
  @IsOptional()
  @IsString()
  confirm?: string;

  @IsOptional()
  @IsBoolean()
  inventoryItems?: boolean;

  @IsOptional()
  @IsBoolean()
  fixedAssets?: boolean;

  @IsOptional()
  @IsBoolean()
  projects?: boolean;
}

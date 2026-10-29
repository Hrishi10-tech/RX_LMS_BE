import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * Body for `PUT /depreciation/config` — the master on/off switch.
 *
 * `main.ts` sets `forbidNonWhitelisted: true`, so every field the UI sends has
 * to be declared here or the whole request is a hard 400. Same failure that
 * broke `routeAs` on receive-indent and `durationValue`/`durationUnit` on
 * UpdateRequestDto.
 */
export class SetDepreciationConfigDto {
  @IsBoolean()
  enabled!: boolean;

  /**
   * Why it was changed. Optional, but worth asking for: an auditor looking at
   * a quarter with no depreciation charge deserves an answer from the system
   * rather than from somebody's memory.
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

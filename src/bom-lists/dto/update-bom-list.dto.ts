import { IsEnum, IsInt, IsOptional, IsString, IsUUID, IsArray, Min, MaxLength } from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

/**
 * Body shape for PATCH /bom-lists/:id. All fields optional — the service
 * only writes what's present. Server enforces "DRAFT only" before applying.
 */
export class UpdateBomListDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  @IsOptional()
  @IsInt()
  @Min(1)
  durationValue?: number;

  @IsOptional()
  @IsEnum(DurationUnit)
  durationUnit?: DurationUnit;

  // Shared procurement purpose for the whole BOM. Inherited by spawned
  // IndentItems whose own line-level purpose is blank.
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  purpose?: string;

  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  responsiblePersonIds?: string[];
}

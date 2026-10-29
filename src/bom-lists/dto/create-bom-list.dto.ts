import { IsEnum, IsInt, IsOptional, IsString, IsUUID, IsArray, Min, MaxLength } from 'class-validator';
import { Nature, DurationUnit } from '@prisma/client';

/**
 * Body shape for POST /bom-lists.
 *
 * List-level settings (project, duration, responsible persons) are
 * captured once and inherited by every ComponentRequest spawned at submit.
 *
 * `nature` is OPTIONAL — the per-row Nature toggle on the BOM editor is
 * the source of truth, and the BomListItem schema has its own default
 * (PERMANENT). When the modal doesn't send `nature`, the BomList row
 * gets the schema default (TEMPORARY), but that value is never read
 * after creation — the submit path uses `line.nature ?? list.nature`
 * and `line.nature` always exists thanks to the per-row default.
 */
export class CreateBomListDto {
  @IsString()
  @MaxLength(120)
  name!: string;

  // Null = "General / Others" (not tied to a specific project).
  @IsOptional()
  @IsUUID()
  projectId?: string | null;

  @IsUUID()
  departmentId!: string;

  @IsOptional()
  @IsEnum(Nature)
  nature?: Nature;

  @IsInt()
  @Min(1, { message: 'durationValue must be at least 1' })
  durationValue!: number;

  @IsEnum(DurationUnit)
  durationUnit!: DurationUnit;

  // Shared procurement purpose for the whole BOM. Optional — inherited by
  // every spawned IndentItem whose own line-level purpose is blank.
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  purpose?: string;

  @IsArray()
  @IsUUID('4', { each: true })
  responsiblePersonIds!: string[];
}

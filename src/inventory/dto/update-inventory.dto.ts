import { IsOptional, IsNumber, IsString, IsEnum, IsUUID, IsArray, IsBoolean, Min, MaxLength } from 'class-validator';
import { ComponentCategory } from '@prisma/client';

export class UpdateInventoryDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  stock?: number;

  /**
   * Why the count is being changed by hand — required whenever `stock`
   * actually changes, and kept in Item History. Stock taken without a request
   * (the CEO picking parts up, a damaged unit, a recount) was otherwise only
   * "10 → 7" with nothing to explain it (owner, 29 Oct).
   */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  stockReason?: string;

  @IsOptional()
  @IsString()
  unit?: string;

  @IsOptional()
  @IsEnum(ComponentCategory)
  category?: ComponentCategory;

  @IsOptional()
  @IsString()
  rackAddress?: string;

  @IsOptional()
  @IsString()
  containerName?: string;

  @IsOptional()
  @IsString()
  trayNumber?: string;

  @IsOptional()
  @IsUUID()
  departmentId?: string;

  // Replace the project-tag set entirely. Undefined = leave as-is, empty array = clear all.
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  projectIds?: string[];

  @IsOptional()
  @IsBoolean()
  isShared?: boolean;
}

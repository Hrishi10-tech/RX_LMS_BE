import { IsEnum, IsNumber, IsString, IsUUID, IsOptional, IsArray, IsBoolean, Min } from 'class-validator';
import { ComponentCategory } from '@prisma/client';

export class CreateInventoryDto {
  @IsString()
  name!: string;

  @IsEnum(ComponentCategory)
  category!: ComponentCategory;

  @IsUUID()
  departmentId!: string;

  @IsNumber()
  @Min(0)
  stock!: number;

  @IsString()
  unit!: string;

  @IsOptional()
  @IsString()
  rackAddress?: string;

  @IsOptional()
  @IsString()
  containerName?: string;

  @IsOptional()
  @IsString()
  trayNumber?: string;

  // Tag this item with zero or more projects (categorisation, not stock binding).
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  projectIds?: string[];

  // Org-wide visibility flag. True → everyone can request this item regardless of dept.
  @IsOptional()
  @IsBoolean()
  isShared?: boolean;

  // Skip the "an archived item has this name — unarchive it?" question; the
  // clerk has said this is a different part.
  @IsOptional()
  @IsBoolean()
  createAnyway?: boolean;
}

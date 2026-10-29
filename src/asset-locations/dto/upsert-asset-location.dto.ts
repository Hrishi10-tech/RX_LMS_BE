import { ArrayUnique, IsArray, IsBoolean, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

export class CreateAssetLocationDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  // Departments that mainly use this room. Many-to-many: a bay can be shared
  // by several teams, and plenty of rooms belong to none. An empty array is
  // meaningful — it clears every tag — so this is a list, never a single id.
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  departmentIds?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateAssetLocationDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  // Omit to leave the tags untouched; send [] to clear them.
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsUUID('4', { each: true })
  departmentIds?: string[];

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

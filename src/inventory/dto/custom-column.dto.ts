import { IsArray, IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';

/**
 * Body for POST /inventory/custom-columns — define a new user-defined column on
 * the components table. `name` is the only hard requirement; the rest carry
 * presentation/visibility metadata the service defaults when absent.
 */
export class CreateCustomColumnDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  fieldType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  visibility?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  visibleToRoles?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  visibleToDepts?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  filterOptions?: string[];
}

/**
 * Body for PATCH /inventory/custom-columns/:columnId. The settings UI saves one
 * facet at a time (just the name, just the visibility set, just the filter
 * options, …), so EVERY field is optional — a partial body with a single key
 * is the normal case.
 */
export class UpdateCustomColumnDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(60)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  fieldType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  visibility?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  visibleToRoles?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  visibleToDepts?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  filterOptions?: string[];
}

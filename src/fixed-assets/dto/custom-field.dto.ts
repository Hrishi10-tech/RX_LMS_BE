import { IsArray, IsBoolean, IsEnum, IsInt, IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';
import { AssetCategory } from '@prisma/client';

/**
 * Custom-field definition bodies.
 *
 * The controller took `@Body() body: any`, and the service's own comment
 * records why that mattered: with `any` there is no metatype, so the global
 * pipe's `whitelist`/`forbidNonWhitelisted` never engage and the raw body
 * reached Prisma — `PATCH {"createdAt":"2001-01-01"}` rewrote the row's
 * createdAt. The service closed that by assigning field by field; this closes
 * the other half, so the body is now checked before it gets there.
 *
 * Shapes taken from the service's own parameter types, which already
 * enumerate exactly these fields. `fieldType` stays a plain string validated
 * against the service's ALLOWED_FIELD_TYPES there, so that list has one home.
 */
export class CreateCustomFieldDto {
  @IsEnum(AssetCategory)
  category!: AssetCategory;

  @IsString()
  @IsNotEmpty({ message: 'A custom field needs a name.' })
  @MaxLength(200)
  name!: string;

  @IsString()
  @IsNotEmpty({ message: 'fieldType is required.' })
  fieldType!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  options?: string[];

  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @IsOptional()
  @IsInt()
  order?: number;
}

/** Every field optional — this is a patch, and the service applies only what arrives. */
export class UpdateCustomFieldDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty({ message: 'A custom field name cannot be blank.' })
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  fieldType?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  options?: string[];

  @IsOptional()
  @IsBoolean()
  required?: boolean;

  @IsOptional()
  @IsInt()
  order?: number;
}

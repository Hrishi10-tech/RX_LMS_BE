import {
  IsArray, IsBoolean, IsDateString, IsEnum, IsInt, IsNumber, IsObject,
  IsOptional, IsString, IsNotEmpty, MaxLength,
} from 'class-validator';
import { AssetCategory, AssetCondition, DepreciationMethod } from '@prisma/client';

/**
 * Create / update bodies for a fixed asset.
 *
 * The controller took `@Body() body: any` on both. The service closed the
 * dangerous half of that — `update` assembles `updateData` field by field
 * rather than handing the raw body to Prisma, after a PATCH carrying
 * `{"createdAt": ...}` was found rewriting a column nobody had offered — but
 * nothing validated the TYPES, so a string where a number belonged reached
 * the database and failed there instead of at the edge.
 *
 * Every field below is one the service actually reads: taken from `create`'s
 * own parameter type and from the `data.*` references in `update`, not from
 * the Prisma model. That distinction matters because the pipe runs with
 * `forbidNonWhitelisted` — a field listed here that the service ignores would
 * be silently accepted, and a field the UI sends that is missing here starts
 * returning 400 on a form that works today.
 *
 * `customValues` stays an open object: its keys are custom-field ids defined
 * at runtime by an admin, so no fixed list can describe them. The
 * custom-fields service validates them on the way in.
 */
const NOTE_MAX = 2000;

/**
 * Money and whole-number fields ARE typed here, and the service keeps its own
 * check as well. That duplication is deliberate rather than sloppy: the DTO
 * answers "is this a number", the service answers "is it a sensible one" —
 * non-negative, finite, under the money cap — and names the field in the
 * message. Only the second one knows the business rule.
 *
 * Checked before typing them: both asset forms coerce at the input
 * (`Number(e.target.value)`), so real numbers arrive and a strict check
 * rejects nothing that works today. Had they sent strings, this would have
 * had to stay loose — a DTO that rejects a payload the service accepts is a
 * regression wearing the clothes of a tightening.
 */


export class CreateFixedAssetDto {
  @IsString()
  @IsNotEmpty({ message: 'An asset needs a name.' })
  @MaxLength(255)
  name!: string;

  @IsEnum(AssetCategory)
  category!: AssetCategory;

  @IsString()
  @IsNotEmpty({ message: 'departmentId is required.' })
  departmentId!: string;

  @IsOptional() @IsString() @MaxLength(255) location?: string;
  @IsOptional() @IsString() locationId?: string;
  @IsOptional() @IsString() custodianId?: string;

  // Free-text custodian for when it is not a person on the system
  // ("Reception", "Common / General"). Nullable: clearing it is meaningful.
  @IsOptional() @IsString() @MaxLength(255) custodianLabel?: string | null;

  @IsOptional() @IsEnum(AssetCondition) condition?: AssetCondition;
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) description?: string;
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) remarks?: string;

  @IsOptional() @IsDateString() warrantyExpiresAt?: string | null;
  @IsOptional() @IsDateString() nextMaintenanceDueAt?: string | null;
  @IsOptional() @IsInt() maintenanceIntervalDays?: number | null;

  @IsOptional() @IsObject() customValues?: Record<string, string>;

  // ---- finance side, all optional so sparse intangible records still work
  @IsOptional() @IsString() assetType?: 'TANGIBLE' | 'INTANGIBLE';
  @IsOptional() @IsString() companyId?: string | null;
  @IsOptional() @IsString() ownership?: 'OWNED' | 'SHARED';
  @IsOptional() @IsNumber() purchaseValue?: number | null;
  @IsOptional() @IsNumber() currentValue?: number | null;
  @IsOptional() @IsDateString() purchaseDate?: string | null;

  // ---- per-asset depreciation overrides
  // The Prisma enum, not a free string: 'NONE' opts an asset out of
  // depreciation entirely, so a typo here would silently keep depreciating
  // something Finance meant to stop.
  @IsOptional() @IsEnum(DepreciationMethod) depreciationMethod?: DepreciationMethod | null;
  @IsOptional() @IsDateString() depreciationStartDate?: string | null;
  @IsOptional() @IsNumber() salvageValue?: number | null;
  @IsOptional() @IsInt() usefulLifeMonths?: number | null;
}

/**
 * Update is a patch, so everything is optional — including `name`, `category`
 * and `departmentId`, which are required at creation.
 *
 * `pictures` and `videos` appear here and not on create: they are written by
 * the upload routes and edited (reordered, removed) through this one.
 */
export class UpdateFixedAssetDto {
  @IsOptional() @IsString() @IsNotEmpty({ message: 'An asset name cannot be blank.' }) @MaxLength(255) name?: string;
  @IsOptional() @IsEnum(AssetCategory) category?: AssetCategory;
  @IsOptional() @IsString() departmentId?: string;

  @IsOptional() @IsString() @MaxLength(255) location?: string;
  @IsOptional() @IsString() locationId?: string | null;
  @IsOptional() @IsString() custodianId?: string | null;
  @IsOptional() @IsString() @MaxLength(255) custodianLabel?: string | null;

  @IsOptional() @IsEnum(AssetCondition) condition?: AssetCondition;
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) description?: string;
  @IsOptional() @IsString() @MaxLength(NOTE_MAX) remarks?: string;

  @IsOptional() @IsDateString() warrantyExpiresAt?: string | null;
  @IsOptional() @IsDateString() nextMaintenanceDueAt?: string | null;
  @IsOptional() @IsInt() maintenanceIntervalDays?: number | null;

  @IsOptional() @IsObject() customValues?: Record<string, string>;

  @IsOptional() @IsArray() @IsString({ each: true }) pictures?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) videos?: string[];

  @IsOptional() @IsString() assetType?: 'TANGIBLE' | 'INTANGIBLE';
  @IsOptional() @IsString() companyId?: string | null;
  @IsOptional() @IsString() ownership?: 'OWNED' | 'SHARED';
  @IsOptional() @IsNumber() purchaseValue?: number | null;
  @IsOptional() @IsNumber() currentValue?: number | null;
  @IsOptional() @IsDateString() purchaseDate?: string | null;

  // The Prisma enum, not a free string: 'NONE' opts an asset out of
  // depreciation entirely, so a typo here would silently keep depreciating
  // something Finance meant to stop.
  @IsOptional() @IsEnum(DepreciationMethod) depreciationMethod?: DepreciationMethod | null;
  @IsOptional() @IsDateString() depreciationStartDate?: string | null;
  @IsOptional() @IsNumber() salvageValue?: number | null;
  @IsOptional() @IsInt() usefulLifeMonths?: number | null;

  // Accepted because the UI sends it on the finance form; the service reads
  // it when deciding whether depreciation applies.
  @IsOptional() @IsBoolean() depreciationEnabled?: boolean;
}

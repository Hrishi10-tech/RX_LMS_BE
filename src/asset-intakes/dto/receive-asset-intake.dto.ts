import { IsEnum, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { AssetCategory, AssetCondition, AssetOwnership, FixedAssetType } from '@prisma/client';

// Mirrors ASSET_MONEY_CAP in fixed-assets.service — the Decimal(14,2) ceiling.
const MONEY_CAP = 1_000_000_000_000;

/**
 * Body for `POST /asset-intakes/:id/receive` — Finance registering a routed
 * capital item into the fixed-asset register.
 *
 * EVERY field AssetIntakeModal sends must be declared here. `main.ts` sets
 * `forbidNonWhitelisted: true`, so an undeclared property is a hard 400 — the
 * failure mode that broke `routeAs` on receive-indent,
 * `durationValue`/`durationUnit` on UpdateRequestDto, and would have broken the
 * indent slip route. The modal sends: category, condition, assetType,
 * ownership, and conditionally companyId, locationId OR location, custodianId,
 * purchaseValue, count.
 *
 * (`/fixed-assets` itself deliberately takes a loose body and validates
 * field-by-field in the service, because a strict DTO risked 400-ing the whole
 * asset form. This endpoint's payload is small and fixed, so it can be strict.)
 */
export class ReceiveAssetIntakeDto {
  @IsEnum(AssetCategory)
  category!: AssetCategory;

  @IsOptional()
  @IsEnum(AssetCondition)
  condition?: AssetCondition;

  @IsOptional()
  @IsEnum(FixedAssetType)
  assetType?: FixedAssetType;

  @IsOptional()
  @IsEnum(AssetOwnership)
  ownership?: AssetOwnership;

  @IsOptional()
  @IsUUID()
  companyId?: string;

  /** Managed lab/room. Takes precedence over the free-text `location`. */
  @IsOptional()
  @IsUUID()
  locationId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  location?: string;

  @IsOptional()
  @IsUUID()
  custodianId?: string;

  /** Per-unit acquisition cost. Defaults to the intake's snapshot unit value. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(MONEY_CAP)
  purchaseValue?: number;

  /**
   * How many FA-tagged assets to create — one per physical unit. Defaults to
   * the intake's full quantity; the service refuses more than that, so a
   * three-unit delivery can never mint four assets.
   */
  @IsOptional()
  @IsInt()
  @Min(1)
  count?: number;
}

import { Module } from '@nestjs/common';
import { FixedAssetsService } from './fixed-assets.service';
import { FixedAssetsController } from './fixed-assets.controller';
import { FixedAssetApprovalsService } from './fixed-asset-approvals.service';
import { FixedAssetApprovalsController } from './fixed-asset-approvals.controller';
import { FixedAssetCustomFieldsService } from './fixed-asset-custom-fields.service';
import { FixedAssetCustomFieldsController } from './fixed-asset-custom-fields.controller';
import { DepreciationModule } from '../depreciation/depreciation.module';

// Controller registration order matters: more-specific paths must come
// before catch-all routes. /custom-fields and /approvals are siblings of
// /:id endpoints on FixedAssetsController — Nest matches in registration
// order, so the more-specific controllers go first.
@Module({
  imports: [
    // FixedAssetsService.create depends on DepreciationService to auto-fill
    // per-category depreciation defaults at asset-creation time.
    DepreciationModule,
  ],
  controllers: [
    FixedAssetCustomFieldsController,
    FixedAssetApprovalsController,
    FixedAssetsController,
  ],
  providers: [
    FixedAssetCustomFieldsService,
    FixedAssetApprovalsService,
    FixedAssetsService,
  ],
  exports: [FixedAssetsService, FixedAssetApprovalsService, FixedAssetCustomFieldsService],
})
export class FixedAssetsModule {}

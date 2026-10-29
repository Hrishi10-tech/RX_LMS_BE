import { Module } from '@nestjs/common';
import { AssetIntakesController } from './asset-intakes.controller';
import { AssetIntakesService } from './asset-intakes.service';
import { FixedAssetsModule } from '../fixed-assets/fixed-assets.module';

/**
 * Asset intake — the inventory → Finance handoff for capital items.
 *
 * Imports FixedAssetsModule (which exports FixedAssetsService) because
 * registering an intake delegates straight to `FixedAssetsService.create`:
 * that method owns asset-tag generation, per-category depreciation defaults and
 * location resolution, and an intake-created asset must be indistinguishable
 * from a hand-entered one.
 *
 * The producer side lives in InventoryStockService.receiveFromIndent, which
 * writes AssetIntake rows directly via Prisma — no import back this way, so
 * there is no cycle between inventory and fixed assets.
 */
@Module({
  imports: [FixedAssetsModule],
  controllers: [AssetIntakesController],
  providers: [AssetIntakesService],
  exports: [AssetIntakesService],
})
export class AssetIntakesModule {}

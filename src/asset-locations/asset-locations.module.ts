import { Module } from '@nestjs/common';
import { AssetLocationsController } from './asset-locations.controller';
import { AssetLocationsService } from './asset-locations.service';

@Module({
  controllers: [AssetLocationsController],
  providers: [AssetLocationsService],
  exports: [AssetLocationsService],
})
export class AssetLocationsModule {}

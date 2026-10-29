import { Module } from '@nestjs/common';
import { InventoryService } from './inventory.service';
import { InventoryBulkService } from './inventory-bulk.service';
import { InventoryRestoreService } from './inventory-restore.service';
import { InventoryStockService } from './inventory-stock.service';
import { InventoryEventService } from './inventory-event.service';
import { InventoryAllocationService } from './inventory-allocation.service';
import { CustomColumnService } from './custom-column.service';
import { CategorySettingsService } from './category-settings.service';
import { InventoryController } from './inventory.controller';

@Module({
  controllers: [InventoryController],
  providers: [InventoryService, InventoryBulkService, InventoryRestoreService, InventoryStockService, InventoryEventService, CustomColumnService, CategorySettingsService, InventoryAllocationService],
  // Exported because the request/return services enforce project allotments
  // inside their own transactions.
  exports: [InventoryService, InventoryBulkService, InventoryStockService, InventoryEventService, CategorySettingsService, InventoryAllocationService],
})
export class InventoryModule {}

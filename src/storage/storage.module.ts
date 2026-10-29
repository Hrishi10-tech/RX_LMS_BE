import { Global, Module } from '@nestjs/common';
import { StorageService } from './storage.service';
import { StorageController } from './storage.controller';
import { sharedStorage } from './stored-files';
import { StorageMigrationService } from './storage-migration.service';

/**
 * Storage is @Global because multiple feature modules (fixed-assets today;
 * inventory item photos, vendor docs, etc. tomorrow) all want the same
 * provider instance without each having to import StorageModule explicitly.
 *
 * Mirrors the pattern used by NotificationsModule.
 */
@Global()
@Module({
    controllers: [StorageController],
    // One instance shared with the multer upload engine (stored-files.ts),
    // which is built at decorator time, outside the injector.
    providers: [{ provide: StorageService, useFactory: sharedStorage }, StorageMigrationService],
    exports: [StorageService],
})
export class StorageModule {}

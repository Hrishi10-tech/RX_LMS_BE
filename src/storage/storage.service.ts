import { Injectable, Logger } from '@nestjs/common';
import { StorageProvider } from './storage.types';
import { LocalStorageProvider } from './providers/local.provider';
import { S3StorageProvider } from './providers/s3.provider';
import { signReadUrl } from './signed-url';

/**
 * Storage facade. Consumer code injects this and calls the StorageProvider
 * methods directly — the active backend (local vs s3) is invisible.
 *
 * Provider is picked once at boot from `STORAGE_PROVIDER` env. Defaults to
 * local so a fresh `npm run start:dev` works without any extra setup.
 */
@Injectable()
export class StorageService implements StorageProvider {
    private readonly logger = new Logger(StorageService.name);
    private readonly provider: StorageProvider;

    constructor() {
        const which = (process.env.STORAGE_PROVIDER || 'local').toLowerCase();
        switch (which) {
            case 's3':
                this.provider = new S3StorageProvider();
                break;
            case 'local':
            default:
                this.provider = new LocalStorageProvider();
                break;
        }
        this.logger.log(`Active storage provider: ${this.provider.name}`);
    }

    get name() {
        return this.provider.name;
    }

    putObject(key: string, buffer: Buffer, contentType: string) {
        return this.provider.putObject(key, buffer, contentType);
    }

    /** A signed link served by this app, for either store — see signed-url.ts. */
    async getReadUrl(key: string, expiresSec?: number) {
        return signReadUrl(key, expiresSec);
    }

    deleteObject(key: string) {
        return this.provider.deleteObject(key);
    }

    readObject(key: string) {
        return this.provider.readObject(key);
    }

    exists(key: string) {
        return this.provider.exists(key);
    }

    /** S3 only — see S3StorageProvider.versioningStatus. */
    async versioningStatus(): Promise<'Enabled' | 'Suspended' | 'Off' | 'unknown'> {
        const p: any = this.provider;
        return typeof p.versioningStatus === 'function' ? p.versioningStatus() : 'unknown';
    }

    generateKey(prefix: string, extension: string) {
        return this.provider.generateKey(prefix, extension);
    }

    /**
     * Escape hatch for the local-mode storage controller — it needs the raw
     * provider to verify signed URLs and stream files. Other callers should
     * never reach for this.
     */
    asLocal(): LocalStorageProvider | null {
        return this.provider instanceof LocalStorageProvider ? this.provider : null;
    }
}

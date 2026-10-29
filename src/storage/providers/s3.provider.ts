import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { StorageProvider } from '../storage.types';
import { normaliseKeyPrefix } from '../key-prefix.util';

/**
 * S3-compatible storage. Works with AWS S3, Cloudflare R2, MinIO, DigitalOcean
 * Spaces, and any other S3-protocol-compatible service. Activated by setting
 * `STORAGE_PROVIDER=s3` and the corresponding S3_* env vars.
 *
 * Why S3 and not "blob storage in Postgres" or "GridFS": at 300+ users a few
 * photos per asset becomes hundreds of MB to GB. Postgres LOBs are slow to
 * query around, slow to back up, and tie storage capacity to DB capacity.
 * Object storage scales independently and is the industry-standard answer.
 *
 * The AWS SDK packages (`@aws-sdk/client-s3` and `@aws-sdk/s3-request-presigner`)
 * are loaded lazily inside the constructor so that local-mode dev installs
 * don't have to pull them. If you flip `STORAGE_PROVIDER=s3` without installing
 * them, you'll get a clear error pointing at the missing dep.
 *
 * Reads return presigned GET URLs with a short expiry (default 5 min). Writes
 * currently go through the backend (multer buffers → SDK PutObject) — the
 * presigned-PUT optimisation (browser uploads direct to S3, backend never
 * touches the bytes) is a follow-up if/when photo volume warrants it.
 */
export class S3StorageProvider implements StorageProvider {
    readonly name = 's3' as const;
    private readonly logger = new Logger(S3StorageProvider.name);
    private readonly bucket: string;
    private readonly region: string;
    /** `S3_PREFIX`, normalised — the folder every file lives under. See key-prefix.util. */
    private readonly prefix: string;
    private readonly client: any; // @aws-sdk/client-s3 S3Client — lazy import
    private readonly PutObjectCommand: any;
    private readonly GetObjectCommand: any;
    private readonly DeleteObjectCommand: any;
    private readonly HeadObjectCommand: any;
    private readonly GetBucketVersioningCommand: any;
    private readonly getSignedUrl: any;

    constructor() {
        this.bucket = process.env.S3_BUCKET || '';
        this.region = process.env.S3_REGION || 'us-east-1';
        this.prefix = normaliseKeyPrefix(process.env.S3_PREFIX);
        if (!this.bucket) {
            throw new Error('S3StorageProvider: S3_BUCKET env var is required.');
        }

        // Lazy load — `require` instead of `import` so the bundle doesn't
        // crash at boot in local mode where these packages may not be installed.
        let s3Sdk: any;
        let presigner: any;
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require: aws-sdk is optional in local mode, missing-module caught below
            s3Sdk = require('@aws-sdk/client-s3');
            // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy require: aws-sdk is optional in local mode, missing-module caught below
            presigner = require('@aws-sdk/s3-request-presigner');
        } catch {
            throw new Error(
                'S3StorageProvider: @aws-sdk/client-s3 and @aws-sdk/s3-request-presigner are not installed. ' +
                'Run `npm i @aws-sdk/client-s3 @aws-sdk/s3-request-presigner` in backend/ before setting STORAGE_PROVIDER=s3.'
            );
        }

        this.PutObjectCommand = s3Sdk.PutObjectCommand;
        this.GetObjectCommand = s3Sdk.GetObjectCommand;
        this.DeleteObjectCommand = s3Sdk.DeleteObjectCommand;
        this.HeadObjectCommand = s3Sdk.HeadObjectCommand;
        this.GetBucketVersioningCommand = s3Sdk.GetBucketVersioningCommand;
        this.getSignedUrl = presigner.getSignedUrl;

        const config: any = { region: this.region };
        // Optional credentials override (otherwise SDK reads from env / IAM role).
        if (process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY) {
            config.credentials = {
                accessKeyId: process.env.S3_ACCESS_KEY_ID,
                secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
            };
        }
        // S3_ENDPOINT lets us point at R2 / MinIO / Spaces by URL.
        if (process.env.S3_ENDPOINT) {
            config.endpoint = process.env.S3_ENDPOINT;
            // Path-style is required by MinIO and most non-AWS providers.
            config.forcePathStyle = process.env.S3_FORCE_PATH_STYLE !== 'false';
        }

        this.client = new s3Sdk.S3Client(config);
        this.logger.log(`S3 storage: bucket=${this.bucket} folder=${this.prefix || '(top)'} region=${this.region}${process.env.S3_ENDPOINT ? ` endpoint=${process.env.S3_ENDPOINT}` : ''}`);
    }

    /** The key as the bucket sees it. Callers always pass the key without the folder. */
    private objectKey(key: string): string {
        return this.prefix + key;
    }

    generateKey(prefix: string, extension: string): string {
        // Same shape as LocalStorageProvider so keys are interchangeable
        // when migrating between providers (just `aws s3 sync ./uploads/ s3://bucket/`).
        const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeExt = extension.replace(/^\.+/, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
        return `${safePrefix}/${randomUUID()}.${safeExt}`;
    }

    async putObject(key: string, buffer: Buffer, contentType: string): Promise<{ key: string }> {
        await this.client.send(new this.PutObjectCommand({
            Bucket: this.bucket,
            Key: this.objectKey(key),
            Body: buffer,
            ContentType: contentType,
            // Force private — read access only via presigned URLs.
            ACL: 'private',
        }));
        return { key };
    }

    async getReadUrl(key: string, expiresSec = 300): Promise<string> {
        const command = new this.GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) });
        return this.getSignedUrl(this.client, command, { expiresIn: expiresSec });
    }

    async readObject(key: string): Promise<{ stream: NodeJS.ReadableStream; contentType?: string; size?: number } | null> {
        try {
            const out = await this.client.send(new this.GetObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }));
            return { stream: out.Body, contentType: out.ContentType, size: out.ContentLength };
        } catch (err: any) {
            if (err?.name === 'NoSuchKey' || err?.$metadata?.httpStatusCode === 404) return null;
            throw err;
        }
    }

    /**
     * Is version history on for the bucket? With it, a deleted or overwritten
     * file can be recovered — the bucket is then its own backup. 'unknown' when
     * the credentials may not read the setting.
     */
    async versioningStatus(): Promise<'Enabled' | 'Suspended' | 'Off' | 'unknown'> {
        try {
            const out = await this.client.send(new this.GetBucketVersioningCommand({ Bucket: this.bucket }));
            return out?.Status === 'Enabled' ? 'Enabled' : out?.Status === 'Suspended' ? 'Suspended' : 'Off';
        } catch {
            return 'unknown';
        }
    }

    async exists(key: string): Promise<boolean> {
        try {
            await this.client.send(new this.HeadObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }));
            return true;
        } catch (err: any) {
            if (err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404) return false;
            throw err;
        }
    }

    async deleteObject(key: string): Promise<void> {
        try {
            await this.client.send(new this.DeleteObjectCommand({ Bucket: this.bucket, Key: this.objectKey(key) }));
        } catch (err: any) {
            // Match LocalStorageProvider's best-effort semantics. Most S3
            // services return 204 for delete-missing anyway, so this catch
            // mostly covers transient network errors.
            this.logger.warn(`deleteObject(${key}): ${err?.message || err}`);
        }
    }
}

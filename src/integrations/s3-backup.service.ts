import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  S3Client,
  HeadBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  DeleteObjectCommand,
  DeleteObjectsCommand,
} from '@aws-sdk/client-s3';

/**
 * S3-backed off-site backup destination.
 *
 * Works against ANY S3-compatible object store:
 *   - AWS S3 (set region, leave endpoint empty).
 *   - Cloudflare R2 (set endpoint `https://<accountid>.r2.cloudflarestorage.com`).
 *   - Backblaze B2 (set endpoint `https://s3.<region>.backblazeb2.com`).
 *   - DigitalOcean Spaces (set endpoint `https://<region>.digitaloceanspaces.com`).
 *   - MinIO / self-hosted (set endpoint to the install).
 *
 * Each blob is AES-256-GCM encrypted with VAULT_SECRET_KEY before
 * upload, so a leaked access key + bucket still doesn't reveal data
 * without the encryption key.
 *
 * This service is stateless wrt config: every method takes the
 * decrypted access keys + bucket info at call time. Storage +
 * decryption happens in BackupConfigService.
 */
@Injectable()
export class S3BackupService {
  private readonly logger = new Logger(S3BackupService.name);

  /**
   * Resolve the encryption key the same way VaultCryptoService does so
   * the encrypted blobs are decipherable by anyone with the key (the
   * app itself, or the operator with a restored copy of .env).
   */
  private getKey(): Buffer {
    const raw = process.env.VAULT_SECRET_KEY;
    if (!raw || raw.length < 32) {
      throw new Error(
        'VAULT_SECRET_KEY is missing or shorter than 32 characters. Cannot encrypt backups.',
      );
    }
    return Buffer.from(raw.substring(0, 32), 'utf8');
  }

  /**
   * Encrypt the on-disk archive in-place to a sibling `.enc` file.
   * Format: [12-byte IV][16-byte authTag][ciphertext]. Self-contained
   * so the decrypt routine doesn't need any out-of-band metadata.
   */
  private encryptFile(srcPath: string): { encPath: string; size: number } {
    const key = this.getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = fs.readFileSync(srcPath);
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const blob = Buffer.concat([iv, authTag, enc]);
    const encPath = srcPath + '.enc';
    fs.writeFileSync(encPath, blob);
    return { encPath, size: blob.length };
  }

  /**
   * Build an S3 client from raw credentials. `endpoint` is optional —
   * pass it for non-AWS S3-compatible providers. For AWS, leave it
   * undefined and let the SDK derive the host from `region`.
   *
   * `forcePathStyle: true` is set when endpoint is provided because
   * most S3-compatibles (MinIO, B2, R2) don't support the virtual-host
   * URL style that AWS uses.
   */
  private buildClient(cfg: {
    accessKeyId: string;
    secretAccessKey: string;
    region: string;
    endpoint?: string;
  }): S3Client {
    return new S3Client({
      region: cfg.region,
      credentials: {
        accessKeyId: cfg.accessKeyId,
        secretAccessKey: cfg.secretAccessKey,
      },
      ...(cfg.endpoint
        ? { endpoint: cfg.endpoint, forcePathStyle: true }
        : {}),
    });
  }

  /**
   * Probe the bucket + credentials. HeadBucket is the cheapest call
   * that proves "I have at least read access to this bucket name."
   * Distinguishes the three common configuration mistakes with clear
   * messages.
   */
  async testConnection(cfg: {
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    region: string;
    endpoint?: string;
  }): Promise<{ ok: true; bucket: string; region: string }> {
    if (!cfg.bucket) throw new BadRequestException('Bucket name is required.');
    if (!cfg.region) throw new BadRequestException('Region is required (e.g. "us-east-1", "auto" for R2).');

    const client = this.buildClient(cfg);
    try {
      await client.send(new HeadBucketCommand({ Bucket: cfg.bucket }));
      return { ok: true, bucket: cfg.bucket, region: cfg.region };
    } catch (e: any) {
      // The AWS SDK surfaces these as either `name` ('NotFound',
      // 'Forbidden') or `$metadata.httpStatusCode`.
      const name = e?.name || e?.Code || '';
      const status = e?.$metadata?.httpStatusCode;
      if (name === 'NotFound' || status === 404) {
        throw new BadRequestException(
          `Bucket "${cfg.bucket}" not found. Check the name + that the access key has permission to see it.`,
        );
      }
      if (name === 'Forbidden' || status === 403) {
        throw new BadRequestException(
          `Access denied to bucket "${cfg.bucket}". The access key needs s3:PutObject, s3:DeleteObject, s3:ListBucket, and s3:GetBucketLocation on it.`,
        );
      }
      if (name === 'InvalidAccessKeyId' || /InvalidAccessKey|SignatureDoesNotMatch|UnrecognizedClientException/i.test(String(e?.message))) {
        throw new BadRequestException('Access key ID or secret access key is invalid.');
      }
      throw new BadRequestException(`S3 error: ${e?.message || 'unknown'}`);
    } finally {
      client.destroy();
    }
  }

  /**
   * Upload an encrypted backup. The local archive is encrypted to a
   * sibling .enc file first; then the .enc bytes are PutObject'd to
   *   <prefix>/backups/<YYYY-MM>/<originalFilename>.enc
   * inside the bucket.
   *
   * Returns the S3 object key so the caller can store it for later
   * deletion (retention) without needing to ListObjects first.
   */
  async uploadEncryptedBackup(
    cfg: {
      accessKeyId: string;
      secretAccessKey: string;
      bucket: string;
      region: string;
      endpoint?: string;
      prefix?: string;
    },
    localArchivePath: string,
  ): Promise<{ key: string; sizeBytes: number; etag?: string }> {
    if (!fs.existsSync(localArchivePath)) {
      throw new BadRequestException(`Backup file not found at ${localArchivePath}`);
    }

    // 1. Encrypt the on-disk archive.
    const { encPath, size } = this.encryptFile(localArchivePath);

    const client = this.buildClient(cfg);
    try {
      // 2. Build the remote key: <prefix>/backups/YYYY-MM/<filename>.enc
      const now = new Date();
      const yyyymm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const filename = path.basename(encPath);
      const prefix = (cfg.prefix || '').replace(/^\/+|\/+$/g, ''); // trim leading/trailing slashes
      const key = (prefix ? `${prefix}/` : '') + `backups/${yyyymm}/${filename}`;

      const body = fs.readFileSync(encPath);
      const result = await client.send(
        new PutObjectCommand({
          Bucket: cfg.bucket,
          Key: key,
          Body: body,
          ContentType: 'application/octet-stream',
          // Tag the object so retention sweeps can be filtered without
          // ListObjects' overhead. Not all S3-compatibles support
          // tagging — silently ignored where unsupported.
          Metadata: {
            'lab-mgmt-backup': '1',
            'created-at': now.toISOString(),
          },
        }),
      );

      this.logger.log(`Uploaded ${key} (${size} bytes) to s3://${cfg.bucket}`);
      return { key, sizeBytes: size, etag: result.ETag?.replace(/^"|"$/g, '') };
    } finally {
      client.destroy();
      // Always clean up the local .enc file — we don't need it on disk
      // once it's uploaded; the unencrypted .tar.gz alongside is still
      // useful for local-restore drills.
      try { fs.unlinkSync(encPath); } catch { /* best-effort */ }
    }
  }

  /**
   * List backup objects already in the bucket. Used by the retention
   * sweep to know what's there before deciding what to delete.
   *
   * Walks via ListObjectsV2 with the `backups/` prefix. Pages through
   * the full set so a long-running lab with hundreds of blobs doesn't
   * hit the 1000-key page limit.
   */
  async listBackups(cfg: {
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    region: string;
    endpoint?: string;
    prefix?: string;
  }): Promise<Array<{ key: string; sizeBytes: number; uploadedAt: Date }>> {
    const client = this.buildClient(cfg);
    const results: Array<{ key: string; sizeBytes: number; uploadedAt: Date }> = [];
    try {
      const cfgPrefix = (cfg.prefix || '').replace(/^\/+|\/+$/g, '');
      const listPrefix = (cfgPrefix ? `${cfgPrefix}/` : '') + 'backups/';
      let continuationToken: string | undefined = undefined;

      do {
        const res = await client.send(
          new ListObjectsV2Command({
            Bucket: cfg.bucket,
            Prefix: listPrefix,
            ContinuationToken: continuationToken,
          }),
        );
        for (const obj of res.Contents || []) {
          if (!obj.Key || !obj.Key.endsWith('.enc')) continue;
          // S3's LastModified is the upload time. We use that as the
          // canonical timestamp rather than parsing the filename — it's
          // always set and always accurate.
          results.push({
            key: obj.Key,
            sizeBytes: obj.Size || 0,
            uploadedAt: obj.LastModified || new Date(),
          });
        }
        continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (continuationToken);
    } catch (e: any) {
      this.logger.warn(`listBackups failed: ${e?.message || e}`);
    } finally {
      client.destroy();
    }
    return results;
  }

  /**
   * Download an encrypted backup object and return the raw encrypted
   * bytes. Decryption happens in the caller (BackupConfigService).
   */
  async downloadEncryptedBackup(
    cfg: {
      accessKeyId: string;
      secretAccessKey: string;
      bucket: string;
      region: string;
      endpoint?: string;
    },
    key: string,
  ): Promise<Buffer> {
    const client = this.buildClient(cfg);
    try {
      const res = await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
      // res.Body is a stream in Node. Drain it to a Buffer. The AWS SDK
      // v3 exposes transformToByteArray() on the stream wrapper but it's
      // not in the TS types yet — cast then call.
      const body: any = res.Body;
      if (!body) throw new BadRequestException(`S3 object ${key} returned an empty body.`);
      if (typeof body.transformToByteArray === 'function') {
        return Buffer.from(await body.transformToByteArray());
      }
      // Fallback: stream → buffer the old-school way for environments
      // where the helper isn't present.
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks);
    } finally {
      client.destroy();
    }
  }

  /**
   * Batch delete — up to 1000 keys per call (S3 API max). Single
   * round-trip vs the N round-trips a serial loop would take. Used by
   * the retention sweep.
   *
   * Returns the number of successfully deleted keys. Failures are
   * logged but don't abort the batch — same "best-effort, log + move
   * on" semantics as the single-delete path.
   */
  async deleteBackupsBatch(
    cfg: {
      accessKeyId: string;
      secretAccessKey: string;
      bucket: string;
      region: string;
      endpoint?: string;
    },
    keys: string[],
  ): Promise<number> {
    if (keys.length === 0) return 0;
    const client = this.buildClient(cfg);
    try {
      let totalDeleted = 0;
      // Chunk into 1000-key batches (S3's hard limit per DeleteObjects).
      // Most real retention sweeps will be one chunk; the chunk loop is
      // here so a long-lived bucket with thousands of old blobs still
      // gets through one sweep.
      for (let i = 0; i < keys.length; i += 1000) {
        const chunk = keys.slice(i, i + 1000);
        const res = await client.send(new DeleteObjectsCommand({
          Bucket: cfg.bucket,
          Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: false },
        }));
        for (const err of res.Errors || []) {
          this.logger.warn(`S3 batch delete error on ${err.Key}: ${err.Code} ${err.Message}`);
        }
        totalDeleted += (res.Deleted || []).length;
      }
      return totalDeleted;
    } finally {
      client.destroy();
    }
  }

  /** Delete a single backup object. Used by the retention sweep. */
  async deleteBackup(
    cfg: {
      accessKeyId: string;
      secretAccessKey: string;
      bucket: string;
      region: string;
      endpoint?: string;
    },
    key: string,
  ): Promise<void> {
    const client = this.buildClient(cfg);
    try {
      await client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: key }));
      this.logger.log(`Deleted s3://${cfg.bucket}/${key}`);
    } finally {
      client.destroy();
    }
  }
}

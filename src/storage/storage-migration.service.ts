import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as path from 'path';
import { StorageService } from './storage.service';
import { mimeForPath } from './stored-files';


/**
 * Copies files saved on the server disk (everything uploaded before files
 * moved to S3) into the bucket, once, at boot.
 *
 * Runs only when STORAGE_PROVIDER=s3 and there is a local uploads folder.
 * Idempotent: a file already in the bucket is skipped, so every later boot is
 * a quick pass that copies nothing. Keys mirror the stored paths
 * (`uploads/<folder>/<name>` → `<folder>/<name>`), so no database row changes.
 * Local copies are left in place — deleting them is a decision for whoever runs
 * the server, after checking the bucket. Never throws: a failed copy is logged
 * and retried on the next boot, and must not stop the app starting.
 */
@Injectable()
export class StorageMigrationService implements OnApplicationBootstrap {
  private readonly logger = new Logger('StorageMigration');

  constructor(private readonly storage: StorageService) {}

  onApplicationBootstrap(): void {
    if (this.storage.name !== 's3') return;
    void this.warnIfVersioningOff();
    void copyLocalUploadsToBucket(this.storage, this.logger).catch((err) =>
      this.logger.error(`Moving local uploads to S3 failed: ${err?.message || err}`),
    );
  }

  /** Without version history a deleted or overwritten file is gone for good — say so loudly. */
  private async warnIfVersioningOff(): Promise<void> {
    const status = await this.storage.versioningStatus();
    if (status === 'Enabled') this.logger.log('S3 bucket version history is ON — deleted or replaced files can be recovered.');
    else if (status === 'unknown') this.logger.warn('S3 bucket version history could not be read with these keys (they lack s3:GetBucketVersioning). Check in the AWS console that Versioning is ON for the bucket.');
    else this.logger.error(`S3 bucket version history is ${status.toUpperCase()} — turn on Versioning for the bucket, or a deleted or replaced file cannot be recovered.`);
  }
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.isFile()) out.push(p);
  }
  return out;
}

/**
 * Copy every file under the local uploads folder that the bucket does not yet
 * have. Used at boot (above) and straight after a restore lays files down on
 * disk — on a host whose disk is replaced at every deploy, a restore that only
 * wrote locally would lose them again at the next one.
 */
export async function copyLocalUploadsToBucket(
  storage: StorageService,
  logger: Logger = new Logger('StorageMigration'),
): Promise<{ copied: number; alreadyThere: number; failed: number }> {
  const root = path.resolve(process.env.LOCAL_STORAGE_ROOT || './uploads');
  const result = { copied: 0, alreadyThere: 0, failed: 0 };
  let files: string[];
  try {
    files = await walk(root);
  } catch {
    return result; // no local uploads folder — nothing to move
  }
  for (const abs of files) {
    const key = path.relative(root, abs).split(path.sep).join('/');
    if (path.basename(key).startsWith('.')) continue; // probes and markers, not uploads
    try {
      if (await storage.exists(key)) { result.alreadyThere++; continue; }
      const body = await fs.readFile(abs);
      await storage.putObject(key, body, mimeForPath(key));
      result.copied++;
    } catch (err: any) {
      result.failed++;
      logger.warn(`Could not copy ${key} to S3: ${err?.message || err}`);
    }
  }
  if (files.length) {
    logger.log(`Local uploads → S3: ${result.copied} copied, ${result.alreadyThere} already there, ${result.failed} failed.`);
  }
  return result;
}

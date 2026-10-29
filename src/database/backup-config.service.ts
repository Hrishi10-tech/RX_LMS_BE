import { sharedStorage } from '../storage/stored-files';
import { copyLocalUploadsToBucket } from '../storage/storage-migration.service';
import { Injectable, BadRequestException, ServiceUnavailableException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { VaultCryptoService, GithubBackupService, S3BackupService } from '../integrations';
import { DatabaseManagerService } from './database-manager.service';
import { BackupAlertService } from './backup-alert.service';
import { ARCHIVE_FAILED, CADENCE, Destination, isDue } from './backup-alert-policy';
import { copyTreeNoSymlinks } from './safe-copy-tree.util';

/**
 * Singleton config + orchestration for off-site backups.
 *
 * Two supported destinations:
 *   - GitHub: encrypted tar.gz pushed to a private repo via the
 *     Contents API. Free option for personal accounts.
 *   - S3: encrypted tar.gz PutObject'd to any S3-compatible bucket
 *     (AWS S3, Cloudflare R2, Backblaze B2, DO Spaces, MinIO). The
 *     production-standard option.
 *
 * Every backup blob is AES-256-GCM encrypted with VAULT_SECRET_KEY
 * before upload, so a leaked PAT/access key + leaked repo/bucket
 * still doesn't reveal data.
 *
 * Responsibilities:
 *   - Read/write the BackupConfig row (encrypted credentials + last-run
 *     telemetry). Both GitHub PAT and S3 access keys live here, all
 *     AES-256-GCM encrypted via VaultCryptoService.
 *   - Decrypt credentials at call time.
 *   - Route `runBackup` to the active destination.
 *   - Enforce retention policy after each successful backup so the
 *     off-site copy doesn't grow unbounded.
 *
 * Encrypted blobs never leave this service; the controller and cron
 * only ever see `configured / enabled / lastBackupResult` style fields.
 */
@Injectable()
export class BackupConfigService {
  private readonly logger = new Logger(BackupConfigService.name);

  /**
   * Retention policy. Applied after every successful backup.
   *
   *   - Keep ALL backups from the last 24 hours.
   *   - Then keep ONE per day for the previous 30 days.
   *   - Then keep ONE per month for the previous 12 months.
   *   - Anything older than 12 months is deleted.
   */
  private readonly RETENTION_HOURLY_HOURS = 24;
  private readonly RETENTION_DAILY_DAYS = 30;
  private readonly RETENTION_MONTHLY_MONTHS = 12;

  constructor(
    private prisma: PrismaClient,
    private crypto: VaultCryptoService,
    private github: GithubBackupService,
    private s3: S3BackupService,
    private databaseManager: DatabaseManagerService,
    private alerts: BackupAlertService,
  ) {}

  /**
   * Public-safe view of the config — never returns encrypted blobs.
   * Renders the "is backup configured + healthy?" panel on the
   * Database Manager page. Reports state for BOTH destinations so the
   * UI can show which one is active and offer to switch.
   */
  /**
   * Everything the Off-site Backup screen shows, per destination.
   *
   * Each destination reports its own switch, schedule, last attempt, last
   * SUCCESS and result. The top-level fields are a summary across both, kept
   * so nothing reading the old shape breaks: `configured` = at least one
   * destination is active, `lastBackupSucceededAt` = newest success anywhere.
   */
  async getStatus() {
    const row = await this.prisma.backupConfig.findFirst();
    const dest = (d: Destination) => {
      const s3 = d === 'S3';
      return {
        configured: row ? this.isConfigured(row, d) : false,
        enabled: row ? (s3 ? row.s3Enabled : row.githubEnabled) : false,
        schedule: CADENCE[d].label,
        lastAttemptAt: row ? (s3 ? row.s3LastAttemptAt : row.githubLastAttemptAt) : null,
        lastSucceededAt: row ? (s3 ? row.s3LastSucceededAt : row.githubLastSucceededAt) : null,
        lastResult: row ? (s3 ? row.s3LastResult : row.githubLastResult) : null,
      };
    };
    return {
      configured: row ? (this.isActive(row, 'S3') || this.isActive(row, 'GITHUB')) : false,
      github: { ...dest('GITHUB'), repo: row?.githubRepo ?? null, branch: row?.githubBranch ?? null },
      s3: {
        ...dest('S3'),
        bucket: row?.s3Bucket ?? null,
        region: row?.s3Region ?? null,
        prefix: row?.s3Prefix ?? null,
        endpoint: row?.s3Endpoint ?? null,
      },
      lastBackupAt: row?.lastBackupAt ?? null,
      lastBackupSucceededAt: row?.lastBackupSucceededAt ?? null,
      lastBackupResult: row?.lastBackupResult ?? null,
      lastBackupFilename: row?.lastBackupFilename ?? null,
      lastBackupSizeBytes: row?.lastBackupSizeBytes ?? null,
      lastBackupRef: row?.lastBackupRef ?? null,
    };
  }

  // ---- GitHub config -------------------------------------------------------

  /**
   * Save / replace the GitHub PAT + repo. Token is validated by hitting
   * the GitHub API before persisting — saves a separate "test"
   * round-trip and means a saved config is, by construction, working.
   */
  async saveGithubConfig(dto: { token: string; repo: string; branch?: string; enabled?: boolean }) {
    const token = (dto.token || '').trim();
    const repo = (dto.repo || '').trim();
    const branch = (dto.branch || '').trim() || null;
    if (!token) throw new BadRequestException('GitHub token is required.');
    if (!repo) throw new BadRequestException('GitHub repo ("owner/name") is required.');

    const test = await this.github.testConnection(token, repo);
    const { encrypted, iv, authTag } = this.crypto.encrypt(token);

    const existing = await this.prisma.backupConfig.findFirst();
    // Saving GitHub switches GitHub ON and touches nothing of S3's. It used to
    // make GitHub THE destination, which silently turned S3 off — saving a
    // second provider cost you the first. They now run side by side.
    //
    // A new repo means the previous GitHub status describes somewhere else,
    // so it is cleared and the next run writes fresh values.
    const repoChanged = existing?.githubRepo !== repo;
    const data: any = {
      githubEncryptedToken: encrypted,
      githubTokenIv: iv,
      githubTokenAuthTag: authTag,
      githubRepo: repo,
      githubBranch: branch,
      githubEnabled: dto.enabled ?? true,
      ...(repoChanged ? {
        githubLastAttemptAt: null, githubLastSucceededAt: null,
        githubLastResult: null, githubLastAlertAt: null,
      } : {}),
    };
    const row = existing
      ? await this.prisma.backupConfig.update({ where: { id: existing.id }, data })
      : await this.prisma.backupConfig.create({ data });

    return {
      ok: true,
      repo: test.repo,
      defaultBranch: test.defaultBranch,
      enabled: row.githubEnabled,
    };
  }

  /** Test the saved GitHub credential without uploading anything. */
  async testGithubSaved(): Promise<{ ok: true; repo: string; defaultBranch: string }> {
    const { token, repo } = await this.loadGithubDecrypted();
    return this.github.testConnection(token, repo);
  }

  /**
   * Wipe the saved GitHub credential. If GITHUB was the active
   * destination, fall back to NONE so the cron doesn't fire against a
   * half-cleared config.
   */
  async clearGithubCredentials() {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) return { ok: true };
    return this.prisma.backupConfig.update({
      where: { id: row.id },
      data: {
        githubEncryptedToken: null,
        githubTokenIv: null,
        githubTokenAuthTag: null,
        githubRepo: null,
        githubBranch: null,
        // Off with its credentials, so the hourly job never fires at a
        // half-cleared config. S3 is unaffected.
        githubEnabled: false,
        githubLastAlertAt: null,
      },
    });
  }

  // ---- S3 config -----------------------------------------------------------

  /**
   * Save / replace the S3 access key + secret + bucket info. Round-trips
   * the bucket via HeadBucket before persisting — bad creds / wrong
   * bucket / missing permission all surface here with clear messages
   * instead of failing silently on the next cron tick.
   */
  async saveS3Config(dto: {
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    region: string;
    prefix?: string;
    endpoint?: string;
    enabled?: boolean;
  }) {
    const accessKeyId = (dto.accessKeyId || '').trim();
    const secretAccessKey = (dto.secretAccessKey || '').trim();
    const bucket = (dto.bucket || '').trim();
    const region = (dto.region || '').trim();
    const prefix = (dto.prefix || '').trim() || null;
    const endpoint = (dto.endpoint || '').trim() || null;
    if (!accessKeyId) throw new BadRequestException('Access key ID is required.');
    if (!secretAccessKey) throw new BadRequestException('Secret access key is required.');
    if (!bucket) throw new BadRequestException('Bucket name is required.');
    if (!region) throw new BadRequestException('Region is required (e.g. "us-east-1", "auto" for R2).');

    // Round-trip S3 before persisting.
    const test = await this.s3.testConnection({
      accessKeyId, secretAccessKey, bucket, region,
      endpoint: endpoint || undefined,
    });

    // Encrypt access key id AND secret access key separately — same
    // VaultCryptoService that handles vault credentials.
    const keyEnc = this.crypto.encrypt(accessKeyId);
    const secretEnc = this.crypto.encrypt(secretAccessKey);

    const existing = await this.prisma.backupConfig.findFirst();
    // Same rule as GitHub: switches S3 on, leaves GitHub alone. A different
    // bucket means the old status describes somewhere else.
    const bucketChanged = existing?.s3Bucket !== bucket || existing?.s3Region !== region;
    const data: any = {
      s3EncryptedAccessKeyId: keyEnc.encrypted,
      s3AccessKeyIdIv: keyEnc.iv,
      s3AccessKeyIdAuthTag: keyEnc.authTag,
      s3EncryptedSecretKey: secretEnc.encrypted,
      s3SecretKeyIv: secretEnc.iv,
      s3SecretKeyAuthTag: secretEnc.authTag,
      s3Bucket: bucket,
      s3Region: region,
      s3Prefix: prefix,
      s3Endpoint: endpoint,
      s3Enabled: dto.enabled ?? true,
      ...(bucketChanged ? {
        s3LastAttemptAt: null, s3LastSucceededAt: null,
        s3LastResult: null, s3LastAlertAt: null,
      } : {}),
    };
    const row = existing
      ? await this.prisma.backupConfig.update({ where: { id: existing.id }, data })
      : await this.prisma.backupConfig.create({ data });

    return {
      ok: true,
      bucket: test.bucket,
      region: test.region,
      enabled: row.s3Enabled,
    };
  }

  /** Test the saved S3 credentials without uploading anything. */
  async testS3Saved(): Promise<{ ok: true; bucket: string; region: string }> {
    const cfg = await this.loadS3Decrypted();
    return this.s3.testConnection(cfg);
  }

  /**
   * Wipe the saved S3 credential. If S3 was the active destination,
   * fall back to NONE.
   */
  async clearS3Credentials() {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) return { ok: true };
    return this.prisma.backupConfig.update({
      where: { id: row.id },
      data: {
        s3EncryptedAccessKeyId: null,
        s3AccessKeyIdIv: null,
        s3AccessKeyIdAuthTag: null,
        s3EncryptedSecretKey: null,
        s3SecretKeyIv: null,
        s3SecretKeyAuthTag: null,
        s3Bucket: null,
        s3Region: null,
        s3Prefix: null,
        s3Endpoint: null,
        // Off with its credentials. GitHub is unaffected.
        s3Enabled: false,
        s3LastAlertAt: null,
      },
    });
  }

  // ---- Destination + enable toggle -----------------------------------------

  /**
   * Switch one destination on or off without losing its credentials.
   *
   * Replaces the old pair of endpoints — a global on/off plus "which ONE
   * destination" — because the two destinations are independent now. Turning
   * S3 off says nothing about GitHub.
   *
   * Turning on requires that destination's credentials to be saved, so you
   * cannot switch on something that will fail every hour from the start.
   */
  async setDestinationEnabled(destination: Destination, enabled: boolean) {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) throw new BadRequestException('No backup config saved yet.');
    if (enabled && !this.isConfigured(row, destination)) {
      throw new BadRequestException(`Save the ${CADENCE[destination].name} credentials first.`);
    }
    return this.prisma.backupConfig.update({
      where: { id: row.id },
      data: destination === 'S3'
        // Turning it off clears its alert throttle, so switching it back on
        // and having it fail alerts straight away.
        ? { s3Enabled: enabled, ...(enabled ? {} : { s3LastAlertAt: null }) }
        : { githubEnabled: enabled, ...(enabled ? {} : { githubLastAlertAt: null }) },
    });
  }

  /**
   * Credentials for this destination are fully saved — ciphertext AND its IV
   * and auth tag. Checking the ciphertext alone let a half-written save
   * through, which then failed later with a confusing decrypt error instead
   * of a clear "not configured".
   */
  isConfigured(row: any, destination: Destination): boolean {
    return destination === 'S3'
      ? !!(row.s3EncryptedAccessKeyId && row.s3AccessKeyIdIv && row.s3AccessKeyIdAuthTag &&
           row.s3EncryptedSecretKey && row.s3SecretKeyIv && row.s3SecretKeyAuthTag &&
           row.s3Bucket && row.s3Region)
      : !!(row.githubEncryptedToken && row.githubTokenIv && row.githubTokenAuthTag && row.githubRepo);
  }

  /**
   * Which destination a list or restore should read from.
   *
   * Configured is the bar, not switched-on: restoring from a GitHub copy you
   * stopped sending to last week is exactly what an old copy is FOR. When both
   * are configured the caller must say which — the same filename can exist in
   * both, and guessing would restore from the wrong one.
   */
  private resolveSource(row: any, requested?: string): Destination {
    if (requested !== undefined) {
      if (requested !== 'S3' && requested !== 'GITHUB') {
        throw new BadRequestException('destination must be S3 or GITHUB.');
      }
      if (!this.isConfigured(row, requested)) {
        throw new BadRequestException(`${CADENCE[requested].name} is not configured.`);
      }
      return requested;
    }
    const configured = (['S3', 'GITHUB'] as Destination[]).filter((d) => this.isConfigured(row, d));
    if (configured.length === 1) return configured[0];
    if (configured.length === 0) throw new BadRequestException('No off-site destination is configured.');
    throw new BadRequestException('Both S3 and GitHub are configured — say which one to use.');
  }

  /** Switched on AND has credentials — the only state the job will send to. */
  isActive(row: any, destination: Destination): boolean {
    const on = destination === 'S3' ? row.s3Enabled : row.githubEnabled;
    return !!on && this.isConfigured(row, destination);
  }

  // ---- Backup run + retention ----------------------------------------------

  /**
   * THE main entry point. Builds one local archive and sends it to every
   * destination that should get it, independently. Used by the manual button
   * (`mode: 'all'`) and the hourly job (`mode: 'due'`).
   *
   *   'due' — only destinations whose schedule says so: S3 every hour, GitHub
   *           once a day (backup-alert-policy CADENCE). Measured from each
   *           one's last success, so a failed run retries on the next tick.
   *   'all' — every switched-on destination, now. A person pressed the button.
   *
   * One destination failing never stops the other. That is the whole reason
   * for having two: an expired GitHub token or a lapsed S3 bill should leave
   * the other one still taking copies. Each result is recorded, and alerted,
   * on its own.
   *
   * The archive is built ONCE however many destinations are due, and only if
   * at least one is — an hourly tick with nothing due costs one row read.
   */
  async runBackup(triggeredBy: string, mode: 'due' | 'all' = 'all'): Promise<{
    ok: boolean;
    filename?: string;
    sizeBytes?: number;
    results: Array<{
      destination: Destination;
      ok: boolean;
      error?: string;
      ref?: string;
      githubPath?: string;
      githubHtmlUrl?: string;
      s3Key?: string;
      retentionDeleted?: number;
    }>;
  }> {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) throw new BadRequestException('Backup is not configured yet.');

    const active = (['S3', 'GITHUB'] as Destination[]).filter((d) => this.isActive(row, d));
    if (active.length === 0) {
      if (mode === 'all') throw new BadRequestException('No off-site destination is switched on.');
      return { ok: true, results: [] };
    }
    const targets = mode === 'all'
      ? active
      : active.filter((d) => isDue({
          destination: d,
          lastSucceededAt: d === 'S3' ? row.s3LastSucceededAt : row.githubLastSucceededAt,
        }));
    if (targets.length === 0) return { ok: true, results: [] };

    // Building the archive can fail too — disk full, a table that will not
    // serialise. That is a failure of EVERY target, recorded and alerted as
    // such, not an exception that skips the bookkeeping.
    let archive: { filename: string; absolutePath: string; sizeBytes: number };
    try {
      archive = await this.databaseManager.createFullArchive(triggeredBy);
    } catch (e: any) {
      const msg = `${ARCHIVE_FAILED}: ${e?.message || e}`.slice(0, 500);
      for (const d of targets) await this.recordResult(row.id, d, msg);
      this.logger.error(msg);
      throw e;
    }

    const results: Awaited<ReturnType<BackupConfigService['runBackup']>>['results'] = [];
    for (const d of targets) {
      try {
        if (d === 'GITHUB') {
          const token = this.crypto.decrypt(row.githubEncryptedToken!, row.githubTokenIv!, row.githubTokenAuthTag!);
          const uploaded = await this.github.uploadEncryptedBackup(
            token, row.githubRepo!, row.githubBranch || undefined, archive.absolutePath,
          );
          // Retention AFTER a successful upload — never delete the only
          // off-site copy before a fresh one exists. Non-fatal.
          let retentionDeleted = 0;
          try {
            retentionDeleted = await this.runGithubRetention(token, row.githubRepo!, row.githubBranch || undefined);
          } catch (re: any) {
            this.logger.warn(`GitHub retention sweep failed (non-fatal): ${re?.message || re}`);
          }
          results.push({
            destination: d, ok: true, ref: uploaded.sha,
            githubPath: uploaded.path, githubHtmlUrl: uploaded.htmlUrl, retentionDeleted,
          });
        } else {
          const cfg = await this.loadS3Decrypted();
          const uploaded = await this.s3.uploadEncryptedBackup(cfg, archive.absolutePath);
          let retentionDeleted = 0;
          try {
            retentionDeleted = await this.runS3Retention(cfg);
          } catch (re: any) {
            this.logger.warn(`S3 retention sweep failed (non-fatal): ${re?.message || re}`);
          }
          results.push({ destination: d, ok: true, ref: uploaded.key, s3Key: uploaded.key, retentionDeleted });
        }
        await this.recordResult(row.id, d, 'OK');
        this.logger.log(`Backup uploaded to ${d} — ${archive.filename} (${archive.sizeBytes} bytes), triggered by ${triggeredBy}`);
      } catch (e: any) {
        const msg = (e?.message || 'Backup failed').slice(0, 500);
        results.push({ destination: d, ok: false, error: msg });
        await this.recordResult(row.id, d, msg);
        this.logger.error(`Backup to ${d} failed: ${msg}`);
      }
    }

    // Summary across destinations, kept for anything reading the row-level
    // columns: last attempt, last success on ANY destination, and an overall
    // result that is 'OK' only if everything sent this run succeeded.
    const failed = results.filter((r) => !r.ok);
    const anyOk = results.some((r) => r.ok);
    await this.prisma.backupConfig.update({
      where: { id: row.id },
      data: {
        lastBackupAt: new Date(),
        ...(anyOk ? { lastBackupSucceededAt: new Date() } : {}),
        lastBackupResult: failed.length === 0
          ? 'OK'
          : failed.map((f) => `${CADENCE[f.destination].name}: ${f.error}`).join(' | ').slice(0, 500),
        lastBackupFilename: archive.filename,
        lastBackupSizeBytes: archive.sizeBytes,
        lastBackupRef: results.find((r) => r.ok)?.ref ?? null,
      },
    });

    // A person pressed the button: if NOTHING went through, say so as an
    // error so it is not mistaken for success. A partial result is returned
    // as data and shown per destination.
    if (mode === 'all' && !anyOk) {
      throw new BadRequestException(failed.map((f) => `${CADENCE[f.destination].name}: ${f.error}`).join(' — '));
    }
    return { ok: failed.length === 0, filename: archive.filename, sizeBytes: archive.sizeBytes, results };
  }

  /**
   * Record one destination's outcome and alert on it.
   *
   * Attempt time always moves; success time only moves on 'OK'. Conflating
   * the two is what made a week of failures read as "0 hours since the last
   * backup". Alerting is best-effort and can never turn a recorded result
   * into an exception.
   */
  private async recordResult(configId: string, destination: Destination, result: string) {
    const ok = result === 'OK';
    const now = new Date();
    await this.prisma.backupConfig.update({
      where: { id: configId },
      data: destination === 'S3'
        ? { s3LastAttemptAt: now, s3LastResult: result, ...(ok ? { s3LastSucceededAt: now } : {}) }
        : { githubLastAttemptAt: now, githubLastResult: result, ...(ok ? { githubLastSucceededAt: now } : {}) },
    }).catch((e) => this.logger.warn(`Could not record ${destination} result: ${e?.message || e}`));
    await (ok ? this.alerts.onSuccess(destination) : this.alerts.onFailure(destination, result))
      .catch((e) => this.logger.warn(`${destination} backup alert not sent: ${e?.message || e}`));
  }

  /**
   * GitHub retention sweep. See class-level RETENTION_* constants for
   * the keep windows. Returns the number of blobs deleted.
   *
   * Rules (each blob checked against ALL windows, kept if it qualifies
   * for ANY):
   *   1. Anything in the last 24h: KEEP.
   *   2. One per day for the last 30 days: KEEP the newest in each day.
   *   3. One per month for the last 12 months: KEEP the newest in each
   *      month.
   *   4. Older than 12 months: DELETE.
   */
  private async runGithubRetention(token: string, repo: string, branch: string | undefined): Promise<number> {
    const blobs = await this.github.listBackups(token, repo);
    if (blobs.length === 0) return 0;

    const keep = this.computeRetentionKeepSet(
      blobs.map((b) => ({ key: b.path, ts: b.uploadedAt })),
    );

    // Parallel deletes — GitHub's API is fine with ~10 concurrent
    // Contents-DELETE calls per repo and the sweep historically had a
    // serial 30+ RTT cost (each delete was a fresh roundtrip).
    // `Promise.allSettled` preserves the "one failure doesn't poison
    // the rest" semantics we want; the inner catch logs each failure.
    const toDelete = blobs.filter((b) => !keep.has(b.path));
    const results = await Promise.allSettled(
      toDelete.map(async (b) => {
        try {
          await this.github.deleteBackup(token, repo, branch, b.path, b.sha);
          return true;
        } catch (e: any) {
          this.logger.warn(`Retention: failed to delete ${b.path}: ${e?.message || e}`);
          return false;
        }
      }),
    );
    const deleted = results.filter((r) => r.status === 'fulfilled' && r.value).length;
    if (deleted > 0) {
      this.logger.log(`Retention: deleted ${deleted}/${blobs.length} GitHub backup blob(s).`);
    }
    return deleted;
  }

  /**
   * S3 retention sweep. Same rules as GitHub retention — see
   * runGithubRetention. Separate method only because the API client
   * is different.
   */
  private async runS3Retention(cfg: {
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    region: string;
    endpoint?: string;
    prefix?: string;
  }): Promise<number> {
    const objects = await this.s3.listBackups(cfg);
    if (objects.length === 0) return 0;

    const keep = this.computeRetentionKeepSet(
      objects.map((o) => ({ key: o.key, ts: o.uploadedAt })),
    );

    // S3 supports batch DeleteObjects (up to 1000 keys per call) — one
    // round-trip instead of N. Even for a single delete, the batch path
    // is a net win because it skips the per-key client warmup overhead
    // a sequential loop incurs.
    const toDelete = objects.filter((o) => !keep.has(o.key)).map((o) => o.key);
    if (toDelete.length === 0) return 0;
    let deleted = 0;
    try {
      deleted = await this.s3.deleteBackupsBatch(cfg, toDelete);
    } catch (e: any) {
      this.logger.warn(`Retention: S3 batch delete failed: ${e?.message || e}`);
    }
    if (deleted > 0) {
      this.logger.log(`Retention: deleted ${deleted}/${objects.length} S3 backup object(s).`);
    }
    return deleted;
  }

  /**
   * Shared retention-keep computation. Takes an opaque [key, timestamp]
   * pair list (so the same logic works for GitHub paths and S3 object
   * keys) and returns the set of keys to KEEP.
   *
   * The "newest in each bucket" rule is what makes this safe: a buggy
   * cron that overwrites yesterday's keeper still leaves a real backup
   * in place; we only ever delete blobs that have a confirmed sibling
   * already in the bucket.
   */
  private computeRetentionKeepSet(blobs: Array<{ key: string; ts: Date }>): Set<string> {
    const now = new Date();
    const hourlyCutoff = new Date(now.getTime() - this.RETENTION_HOURLY_HOURS * 60 * 60 * 1000);
    const dailyCutoff = new Date(now.getTime() - this.RETENTION_DAILY_DAYS * 24 * 60 * 60 * 1000);
    const monthlyCutoff = new Date(
      now.getFullYear(),
      now.getMonth() - this.RETENTION_MONTHLY_MONTHS,
      now.getDate(),
    );

    // Sort newest-first so the first blob seen in each daily/monthly
    // bucket is the one we keep.
    const sorted = [...blobs].sort((a, b) => b.ts.getTime() - a.ts.getTime());

    const keep = new Set<string>();
    // Always retain the most-recent backup regardless of age. `sorted` is
    // newest-first, so sorted[0] is the latest. Without this, if EVERY blob
    // predates monthlyCutoff (e.g. backups were disabled for >12 months) the
    // keep-set would come out empty and retention would delete the only copy
    // of the data that exists.
    if (sorted.length > 0) keep.add(sorted[0].key);
    const seenDays = new Set<string>();
    const seenMonths = new Set<string>();

    for (const b of sorted) {
      const ts = b.ts;
      if (ts >= hourlyCutoff) {
        keep.add(b.key);
        continue;
      }
      if (ts >= dailyCutoff) {
        const dayKey = `${ts.getFullYear()}-${ts.getMonth()}-${ts.getDate()}`;
        if (!seenDays.has(dayKey)) {
          seenDays.add(dayKey);
          keep.add(b.key);
        }
        continue;
      }
      if (ts >= monthlyCutoff) {
        const monthKey = `${ts.getFullYear()}-${ts.getMonth()}`;
        if (!seenMonths.has(monthKey)) {
          seenMonths.add(monthKey);
          keep.add(b.key);
        }
        continue;
      }
      // Anything older than monthlyCutoff falls through to deletion.
    }
    return keep;
  }

  // ---- Restore from off-site (the "one-click recovery" path) --------------

  /**
   * List all backups in one off-site destination (see resolveSource). The
   * UI uses this to show a "restore from cloud" picker — no manual
   * download + decrypt + upload dance required.
   */
  async listOffsiteBackups(destination?: string): Promise<Array<{ key: string; sizeBytes: number; uploadedAt: Date; label: string }>> {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) throw new BadRequestException('No backup config saved yet.');
    const source = this.resolveSource(row, destination);
    if (source === 'GITHUB') {
      const { token, repo } = await this.loadGithubDecrypted();
      const blobs = await this.github.listBackups(token, repo);
      return blobs.map((b) => ({
        key: b.path,
        sizeBytes: b.sizeBytes,
        uploadedAt: b.uploadedAt,
        label: path.basename(b.path),
      }));
    }
    const cfg = await this.loadS3Decrypted();
    const objs = await this.s3.listBackups(cfg);
    return objs.map((o) => ({
      key: o.key,
      sizeBytes: o.sizeBytes,
      uploadedAt: o.uploadedAt,
      label: path.basename(o.key),
    }));
  }

  /**
   * Restore the lab from an off-site backup, one click.
   *
   * Pipeline:
   *   1. Download the .enc blob from the chosen destination (GitHub or S3).
   *   2. Decrypt with VAULT_SECRET_KEY (matches the layout uploadEncryptedBackup
   *      writes: [12B IV][16B authTag][ciphertext]).
   *   3. Write the resulting tar.gz to the local backups/ folder.
   *   4. Untar into a temp dir to extract the inner db_backup_*.json.
   *   5. Copy that JSON into backups/ where DatabaseManagerService expects it.
   *   6. Call DatabaseManagerService.restoreFromBackup(jsonFilename) which
   *      handles the actual wipe + insert + sequence restore.
   *   7. (Optional) If the tarball includes `uploads/`, copy it onto
   *      repoRoot/uploads — overwriting existing uploads. Receipt files,
   *      vendor forms, asset photos all come back this way.
   *
   * Everything else lives in DatabaseManagerService.restoreFromBackup —
   * we don't duplicate the wipe/insert logic, we just feed it the file.
   */
  async restoreFromOffsite(key: string, destination?: string): Promise<{ success: boolean; filename: string; counts: Record<string, number>; rowCount: number; tableCount: number; uploadsRestored: boolean }> {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row) throw new BadRequestException('No backup config saved yet.');
    const source = this.resolveSource(row, destination);
    if (!key || typeof key !== 'string') {
      throw new BadRequestException('Backup key is required.');
    }
    // path.basename guards against any "../" silliness in the supplied key
    // before we use it on disk. Keep the original `key` for the API fetch
    // (the destination needs the full remote path).
    const safeLeaf = path.basename(key);
    if (!safeLeaf.endsWith('.enc')) {
      throw new BadRequestException('Backup key must point at a .enc file.');
    }

    // 1. Fetch the encrypted bytes from the chosen destination.
    let encBuffer: Buffer;
    if (source === 'GITHUB') {
      const { token, repo } = await this.loadGithubDecrypted();
      encBuffer = await this.github.downloadEncryptedBackup(token, repo, key);
    } else {
      const cfg = await this.loadS3Decrypted();
      encBuffer = await this.s3.downloadEncryptedBackup(cfg, key);
    }

    // 2. Decrypt. Format: [12B IV][16B authTag][ciphertext].
    if (encBuffer.length < 12 + 16 + 1) {
      throw new BadRequestException('Encrypted blob is too short to be a valid backup.');
    }
    const iv = encBuffer.subarray(0, 12);
    const authTag = encBuffer.subarray(12, 28);
    const ciphertext = encBuffer.subarray(28);
    const cryptoKey = this.getVaultKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', cryptoKey, iv);
    decipher.setAuthTag(authTag);
    let tarball: Buffer;
    try {
      tarball = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      // Wrong VAULT_SECRET_KEY or tampered blob both surface as auth tag
      // mismatch. Friendly error so the operator knows what to check.
      throw new BadRequestException(
        'Decryption failed — VAULT_SECRET_KEY does not match the one used to encrypt this backup. ' +
        'Restore the original key into the server\'s .env before retrying.',
      );
    }

    // 3. Write the .tar.gz to a temp area + untar.
    const repoRoot = process.cwd();
    const backupsDir = path.join(repoRoot, 'backups');
    if (!fs.existsSync(backupsDir)) fs.mkdirSync(backupsDir, { recursive: true });
    const tarPath = path.join(backupsDir, safeLeaf.replace(/\.enc$/, ''));
    fs.writeFileSync(tarPath, tarball);

    const stagingDir = path.join(backupsDir, '_restore_' + Date.now());
    fs.mkdirSync(stagingDir, { recursive: true });

    // Wrap untar/copy/restore in try/finally so a failure mid-pipeline
    // (corrupt tar, missing JSON, restoreFromBackup throwing on bad
    // data) still cleans up the staging dir. Before this guard, a
    // single bad restore would leave a `_restore_<ts>` dir on disk
    // forever — fills the volume after enough bad attempts.
    try {
      // 4. Untar into staging.
      await new Promise<void>((resolve, reject) => {
        const proc = spawn('tar', ['-xzf', tarPath, '-C', stagingDir], { cwd: repoRoot });
        let stderr = '';
        proc.stderr.on('data', (d) => { stderr += d.toString(); });
        proc.on('error', reject);
        proc.on('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`tar failed (exit ${code}): ${stderr.trim()}`));
        });
      });

      // 5. Find the db_backup_*.json inside the staging dir + copy into
      //    backups/ where DatabaseManagerService expects it.
      const stagedFiles = fs.readdirSync(stagingDir);
      const dbJson = stagedFiles.find((f) => /^db_backup_.*\.json$/.test(f));
      if (!dbJson) {
        throw new BadRequestException('Decrypted archive did not contain a db_backup_*.json file.');
      }
      const targetJsonPath = path.join(backupsDir, dbJson);
      fs.copyFileSync(path.join(stagingDir, dbJson), targetJsonPath);

      // 5a. Also copy the structured pretty-printed copy if it was bundled
      //     (it's just a human-readable mirror, but operators expect to see
      //     it alongside in the backups list).
      const structuredJson = stagedFiles.find((f) => /^db_readable_structured_.*\.json$/.test(f));
      if (structuredJson) {
        fs.copyFileSync(path.join(stagingDir, structuredJson), path.join(backupsDir, structuredJson));
      }

      // 6. Restore uploads/ if the tarball included them. Uploads live in
      //    `<staging>/uploads/<...>` after untar; we lift them onto
      //    `<repoRoot>/uploads/` so receipt files / vendor forms / asset
      //    photos all come back. Existing uploads with the same name are
      //    overwritten (the backup is authoritative).
      const stagedUploads = path.join(stagingDir, 'uploads');
      let uploadsRestored = false;
      if (fs.existsSync(stagedUploads)) {
        const targetUploads = path.join(repoRoot, 'uploads');
        if (!fs.existsSync(targetUploads)) fs.mkdirSync(targetUploads, { recursive: true });
        // Not `cp -Rp`: it recreates symlinks and writes through existing
        // ones, which turns a tampered archive into an arbitrary file write.
        // The off-site tarball is AES-decrypted with this instance's own key,
        // so it is far harder to tamper with than an uploaded one — but the
        // two restore paths should not differ in how much they trust their
        // input, and this one is the older of them. See safe-copy-tree.util.
        const copy = copyTreeNoSymlinks(stagedUploads, targetUploads);
        if (copy.skipped.length) {
          this.logger.warn(
            `Off-site restore skipped ${copy.skipped.length} unsafe upload entries: `
            + copy.skipped.map((s) => `${s.entry} (${s.reason})`).join(', '),
          );
        }
        uploadsRestored = true;
        // In S3 mode the restored files must reach the bucket (see the
        // database-manager restore for why).
        if (sharedStorage().name === 's3') await copyLocalUploadsToBucket(sharedStorage(), this.logger);
      }

      // 7. Hand off to the existing restore engine.
      const result = await this.databaseManager.restoreFromBackup(dbJson);

      this.logger.log(`Off-site restore complete from ${source}: ${key}`);
      return {
        success: true,
        filename: dbJson,
        counts: result.counts || {},
        rowCount: result.rowCount || 0,
        tableCount: result.tableCount || 0,
        uploadsRestored,
      };
    } finally {
      // Always clean up the staging dir. Keep the decrypted .tar.gz +
      // the .json in backups/ so the operator can see the artifact in
      // the "Server Snapshots" list and re-run the restore from local
      // without re-downloading.
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch { /* best-effort */ }
    }
  }

  /**
   * VAULT_SECRET_KEY-derived AES-256 key. Same derivation as
   * GithubBackupService.getKey + S3BackupService.getKey so the same
   * key encrypts AND decrypts blobs.
   */
  private getVaultKey(): Buffer {
    const raw = process.env.VAULT_SECRET_KEY;
    if (!raw || raw.length < 32) {
      throw new BadRequestException(
        'VAULT_SECRET_KEY is missing or shorter than 32 characters. Cannot decrypt backups.',
      );
    }
    return Buffer.from(raw.substring(0, 32), 'utf8');
  }

  // ---- Helpers -------------------------------------------------------------

  /**
   * Decrypt one stored backup credential, turning a decrypt failure into a
   * clear, actionable error instead of an unhandled 500.
   *
   * The realistic cause is a rotated VAULT_SECRET_KEY: the ciphertext in the
   * BackupConfig row was written under the old key and AES-256-GCM auth-tag
   * verification now fails. Previously that bubbled up raw and `github/test`
   * / `s3/test` answered a bare 500 with nothing the admin could act on.
   * The crypto itself is untouched — we never fall back to a weaker path or
   * pretend the credential is usable; we just report WHY and what to do.
   */
  private decryptStoredCredential(label: string, encrypted: string, iv: string, authTag: string): string {
    try {
      return this.crypto.decrypt(encrypted, iv, authTag);
    } catch (err) {
      this.logger.error(
        `Failed to decrypt stored backup credential (${label}): ${err instanceof Error ? err.message : String(err)}. ` +
          `Stored ciphertext does not verify under the current VAULT_SECRET_KEY.`,
      );
      throw new ServiceUnavailableException(
        `The stored ${label} could not be decrypted — the vault encryption key (VAULT_SECRET_KEY) has changed since it was saved. ` +
          `Re-enter and save the backup credentials to fix this.`,
      );
    }
  }

  private async loadGithubDecrypted(): Promise<{ token: string; repo: string; branch?: string }> {
    const row = await this.prisma.backupConfig.findFirst();
    if (!row || !row.githubEncryptedToken || !row.githubTokenIv || !row.githubTokenAuthTag || !row.githubRepo) {
      throw new BadRequestException('GitHub backup is not configured yet.');
    }
    return {
      token: this.decryptStoredCredential(
        'GitHub personal access token',
        row.githubEncryptedToken,
        row.githubTokenIv,
        row.githubTokenAuthTag,
      ),
      repo: row.githubRepo,
      branch: row.githubBranch || undefined,
    };
  }

  private async loadS3Decrypted(): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    region: string;
    prefix?: string;
    endpoint?: string;
  }> {
    const row = await this.prisma.backupConfig.findFirst();
    if (
      !row ||
      !row.s3EncryptedAccessKeyId || !row.s3AccessKeyIdIv || !row.s3AccessKeyIdAuthTag ||
      !row.s3EncryptedSecretKey || !row.s3SecretKeyIv || !row.s3SecretKeyAuthTag ||
      !row.s3Bucket || !row.s3Region
    ) {
      throw new BadRequestException('S3 backup is not configured yet.');
    }
    return {
      accessKeyId: this.decryptStoredCredential(
        'S3 access key ID',
        row.s3EncryptedAccessKeyId,
        row.s3AccessKeyIdIv,
        row.s3AccessKeyIdAuthTag,
      ),
      secretAccessKey: this.decryptStoredCredential(
        'S3 secret access key',
        row.s3EncryptedSecretKey,
        row.s3SecretKeyIv,
        row.s3SecretKeyAuthTag,
      ),
      bucket: row.s3Bucket,
      region: row.s3Region,
      prefix: row.s3Prefix || undefined,
      endpoint: row.s3Endpoint || undefined,
    };
  }
}

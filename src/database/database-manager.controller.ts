import { sharedStorage } from '../storage/stored-files';
import { Controller, Get, Post, Patch, Delete, Body, Param, Query, UseGuards, UseInterceptors, UploadedFile, Res, BadRequestException, ForbiddenException, NotFoundException, InternalServerErrorException, Logger } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { DatabaseManagerService } from './database-manager.service';
import { BackupConfigService } from './backup-config.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { UserRole } from '@prisma/client';
import { Response } from 'express';
import { existsSync } from 'fs';
import { ToggleBackupEnabledDto, RestoreOffsiteBackupDto, SaveGithubConfigDto, SaveS3ConfigDto, WipeTestDataDto } from './dto';

// The typed confirmation the wipe demands. Named so the info endpoint above and
// the guard below can never disagree — the UI reads it from the API rather than
// hardcoding its own copy.
const WIPE_CONFIRM_TOKEN = 'WIPE';

/**
 * The test-data wipe is off unless the operator switches it on deliberately.
 *
 * It used to be gated on NODE_ENV !== 'production', which made the feature
 * unusable everywhere it mattered: the runtime image sets NODE_ENV=production,
 * so a laptop is "production" too — and the one moment this exists for,
 * clearing pilot data before go-live, happens ON the production instance. The
 * button could never be pressed anywhere.
 *
 * An explicit flag is also stricter than what it replaces: a development
 * environment previously allowed the wipe with no opt-in at all. Now nothing
 * does until someone sets this, runs the wipe, and unsets it again.
 *
 * It is one of four gates, not the only one — SUPER_ADMIN only, the typed
 * WIPE token, and a pre-wipe snapshot that must succeed are the others.
 */
const WIPE_ENABLED = () => process.env.ALLOW_TEST_DATA_WIPE === 'true';

@Controller('database-manager')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DatabaseManagerController {
  private readonly logger = new Logger(DatabaseManagerController.name);
  constructor(
    private readonly dbManagerService: DatabaseManagerService,
    private readonly backupConfig: BackupConfigService,
  ) {}

  @Post('backup')
  @Roles(UserRole.SUPER_ADMIN)
  createBackup(@CurrentUser() user: any) {
    return this.dbManagerService.createBackup(user.id);
  }

  @Post('backup-excel')
  @Roles(UserRole.SUPER_ADMIN)
  createExcelBackup(@CurrentUser() user: any) {
    return this.dbManagerService.createExcelBackup(user.id);
  }

  /**
   * Database AND the files it points at, in one downloadable archive.
   *
   * A JSON snapshot carries rows, not bytes. Payment receipts, vendor forms
   * and asset photos live on disk; the database only stores their paths.
   * Restoring JSON alone onto a fresh container leaves rows referring to files
   * that are not there. The off-site pipeline has always shipped both — this
   * is the same archive, available to download without configuring S3 or
   * GitHub first.
   */
  @Post('backup/full')
  @Roles(UserRole.SUPER_ADMIN)
  async createFullBackup(@CurrentUser() user: any) {
    const archive = await this.dbManagerService.createFullArchive(user.id);
    return {
      success: true,
      filename: archive.filename,
      sizeBytes: archive.sizeBytes,
      // In S3 mode the uploaded files live in the bucket (kept by its own
      // version history), not on this server, so the archive cannot hold
      // them — and saying it did was a promise nothing kept.
      message: sharedStorage().name === 's3'
        ? `Backup created — "${archive.filename}". It contains the database. Uploaded files are kept in the S3 bucket, which keeps its own copies — not in this file.`
        : `Full backup created — "${archive.filename}". It contains the database AND the uploaded files.`,
    };
  }

  /** Restore a full archive: uploaded files first, then the database — or, with ?filesOnly=true, just the files. */
  @Post('restore-archive/:filename')
  @Roles(UserRole.SUPER_ADMIN)
  restoreArchive(@Param('filename') filename: string, @Query('filesOnly') filesOnly?: string) {
    return this.dbManagerService.restoreFromArchive(filename, { filesOnly: filesOnly === 'true' || filesOnly === '1' });
  }

  @Post('restore/:filename')
  @Roles(UserRole.SUPER_ADMIN)
  restoreFromBackup(@Param('filename') filename: string) {
    return this.dbManagerService.restoreFromBackup(filename);
  }

  /**
   * Upload a snapshot taken elsewhere, so it can then be restored.
   *
   * The missing half of restore. `POST restore/:filename` only ever read the
   * server's own backups folder, so an operator working purely through the web
   * UI — the normal case on a hosted box with no shell — could download a
   * snapshot but never put one back. That made restore useless for the two
   * situations people actually need it in: moving data onto a freshly deployed
   * instance, and restoring a backup taken before the current release.
   *
   * Held in MEMORY, not written by multer, so a file that turns out not to be
   * a snapshot never touches the disk at all. The service validates the shape
   * and chooses the filename; nothing attacker-supplied reaches the path.
   *
   * 200 MB ceiling: a snapshot is JSON and compresses badly, but it is still
   * one document — the 1 MB global JSON limit would reject every real one.
   */
  @Post('upload')
  @Roles(UserRole.SUPER_ADMIN)
  @UseInterceptors(FileInterceptor('file', {
    storage: memoryStorage(),
    limits: { fileSize: 200 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => {
      const name = file.originalname.toLowerCase();
      // `.tar.gz` is two extensions, so test the whole name rather than
      // splitting on the last dot — which sees "gz" and nothing else.
      if (name.endsWith('.json') || name.endsWith('.tar.gz')) cb(null, true);
      else cb(new BadRequestException('Upload the .json snapshot or a .tar.gz full backup. The Excel export is a readable copy and cannot be restored.'), false);
    },
  }))
  async uploadBackup(@UploadedFile() file?: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file received — send it as `file`.');
    return this.dbManagerService.saveUploadedBackup(file.buffer, file.originalname);
  }

  @Get('backups')
  @Roles(UserRole.SUPER_ADMIN)
  getBackups(@Query('take') take?: string, @Query('skip') skip?: string) {
    // Paged: snapshots only ever accumulate, and the panel used to render one
    // row per file for all of them. Defaults to the first page when the caller
    // passes nothing, so an older frontend keeps working.
    return this.dbManagerService.getBackups({ take: Number(take), skip: Number(skip) });
  }

  @Get('download/:filename')
  @Roles(UserRole.SUPER_ADMIN)
  downloadBackup(@Param('filename') filename: string, @Res() res: Response) {
    const filePath = this.dbManagerService.getBackupFilePath(filename);
    // getBackupFilePath() basename-sanitises the param (no traversal). A missing
    // file must be a clean 404, not an unhandled ENOENT bubbling to a 500 — and
    // since this handler is in @Res() manual mode, a late stream error (client
    // abort) is swallowed in the callback so it can't crash the request.
    if (!existsSync(filePath)) {
      throw new NotFoundException('Backup file not found');
    }
    res.download(filePath, (err) => {
      if (err && !res.headersSent) res.status(500).end();
    });
  }

  @Delete('backups/:filename')
  @Roles(UserRole.SUPER_ADMIN)
  deleteBackup(@Param('filename') filename: string, @CurrentUser() user: any) {
    // The caller is passed so the deletion is recorded against a person.
    // Snapshots are the only copy of the database outside the database, and
    // removing one used to leave nothing behind at all.
    return this.dbManagerService.deleteBackup(filename, { id: user?.id, name: user?.name });
  }

  /**
   * The snapshot history — who removed what, and when.
   *
   * Safe where it sits: the only other GET on this prefix is the exact
   * `backups` path, and the `:filename` route above is a DELETE. If a
   * `@Get('backups/:something')` is ever added it must go BELOW this one, or
   * it will swallow the literal path.
   */
  @Get('backups/history')
  @Roles(UserRole.SUPER_ADMIN)
  snapshotHistory(@Query('take') take?: string, @Query('skip') skip?: string) {
    // parseInt on junk gives NaN, which would reach Prisma and 500. Fall back
    // to the defaults instead, the same way an absent param does.
    const n = (v?: string) => {
      const parsed = v === undefined ? NaN : parseInt(v, 10);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    return this.dbManagerService.listSnapshotAudit(n(take) ?? 100, n(skip) ?? 0);
  }

  // ---- Off-site backup config (GitHub + S3) ------------------------------
  // All super-admin gated. Credentials (GitHub PAT / S3 access keys) are
  // encrypted at rest via VaultCryptoService and never returned over
  // the wire — only "configured / enabled / last-run telemetry"
  // surfaces are exposed. /backup/status returns state for BOTH
  // destinations and /backup/run routes to whichever one is currently
  // active.

  @Get('backup/status')
  @Roles(UserRole.SUPER_ADMIN)
  backupStatus() {
    return this.backupConfig.getStatus();
  }

  // One destination at a time — S3 and GitHub run side by side, so there is
  // no longer a single "active destination" to pick, and no global switch.
  @Patch('backup/enabled')
  @Roles(UserRole.SUPER_ADMIN)
  toggleBackupEnabled(@Body() body: ToggleBackupEnabledDto) {
    return this.backupConfig.setDestinationEnabled(body.destination, body.enabled);
  }

  // Sends to every switched-on destination now, regardless of schedule.
  @Post('backup/run')
  @Roles(UserRole.SUPER_ADMIN)
  runBackup(@CurrentUser() user: any) {
    return this.backupConfig.runBackup(`manual:${user.id}`, 'all');
  }

  /**
   * Off-site restore — list + one-click restore from the active
   * destination (GitHub / S3). The list endpoint returns every backup
   * blob in the destination so the UI can render a picker; the restore
   * endpoint downloads + decrypts + untars + restores in one shot.
   *
   * The body for restore: { key: <full remote path or S3 object key> }.
   * That's what the list endpoint returns as `key` per item.
   */
  @Get('backup/offsite/list')
  @Roles(UserRole.SUPER_ADMIN)
  listOffsiteBackups(@Query('destination') destination?: string) {
    return this.backupConfig.listOffsiteBackups(destination);
  }

  @Post('backup/offsite/restore')
  @Roles(UserRole.SUPER_ADMIN)
  restoreOffsiteBackup(@Body() body: RestoreOffsiteBackupDto) {
    return this.backupConfig.restoreFromOffsite(body.key, body.destination);
  }

  // ---- GitHub destination ---------------------------------------------------

  @Post('github/config')
  @Roles(UserRole.SUPER_ADMIN)
  saveGithubConfig(@Body() body: SaveGithubConfigDto) {
    return this.backupConfig.saveGithubConfig(body);
  }

  @Delete('github/config')
  @Roles(UserRole.SUPER_ADMIN)
  clearGithubConfig() {
    return this.backupConfig.clearGithubCredentials();
  }

  @Post('github/test')
  @Roles(UserRole.SUPER_ADMIN)
  testGithub() {
    return this.backupConfig.testGithubSaved();
  }

  // ---- S3 destination -------------------------------------------------------

  @Post('s3/config')
  @Roles(UserRole.SUPER_ADMIN)
  saveS3Config(@Body() body: SaveS3ConfigDto) {
    return this.backupConfig.saveS3Config(body);
  }

  @Delete('s3/config')
  @Roles(UserRole.SUPER_ADMIN)
  clearS3Config() {
    return this.backupConfig.clearS3Credentials();
  }

  @Post('s3/test')
  @Roles(UserRole.SUPER_ADMIN)
  testS3() {
    return this.backupConfig.testS3Saved();
  }

  // ---- Test-data wipe (destructive — SUPER_ADMIN only) ---------------------
  // Wipes transactional data (requests, indents, BOMs, notifications, audit
  // logs, etc.) so the system can be moved from demo / pilot to production
  // without dragging along stale rows. Caller opts in to also wipe inventory
  // catalog / fixed assets / projects via the body flags. Master data
  // (users, departments, vendors, categories, vault) is always preserved.
  //
  // Atomic — single TRUNCATE ... CASCADE inside one transaction. Soft-delete
  // middleware is bypassed so there are no `deletedAt`-stamped ghosts left
  // behind.
  //
  // Two server-side guardrails on top of the SUPER_ADMIN role gate, because a
  // TRUNCATE…CASCADE is irreversible and a stray POST (script, replayed
  // request, curious client) must not be able to fire it:
  //   1. Hard-block in production — this is a demo→prod cutover tool, never
  //      something to run against a live prod DB.
  //   2. Require an explicit typed `confirm: 'WIPE'` token in the body — the
  //      UI already type-to-confirms, but the API itself must not trust that
  //      and now demands the same token so a raw API call can't skip it.
  /**
   * What the wipe panel needs to render itself honestly: whether this
   * deployment is production (where the wipe is refused outright) and which
   * confirmation token the POST below actually demands.
   *
   * The panel has always probed this path and it did not exist, so the fetch
   * 404'd and the panel silently fell back to its defaults — meaning its
   * production warning could never appear, and the token it asked the user to
   * type was a guess that happened to match. Serving the values from the same
   * place the POST enforces them keeps the two from drifting.
   *
   * Two-segment path, so it cannot collide with the POST below.
   */
  @Get('wipe-test-data/info')
  @Roles(UserRole.SUPER_ADMIN)
  wipeTestDataInfo() {
    return {
      // Informational only — the panel uses it to say which instance you are
      // pointed at. It no longer decides whether the wipe may run.
      production: process.env.NODE_ENV === 'production',
      confirmToken: WIPE_CONFIRM_TOKEN,
      /** Every wipe writes a restorable JSON snapshot and an Excel export first. */
      autoBackup: true,
      /** Whether ALLOW_TEST_DATA_WIPE is set, so the panel can say why the
       *  button will not work rather than letting the operator find out by
       *  typing WIPE and collecting a 403. */
      enabled: WIPE_ENABLED(),
    };
  }

  /**
   * Clear demo / pilot data so the instance can go live.
   *
   * The wipe TRUNCATEs; there is no undo inside the database. So it takes its
   * own safety net first: a restorable JSON snapshot and an Excel export, both
   * written before a single row is touched. If either fails the wipe does not
   * run at all — a backup that only usually happens is not a backup.
   *
   * Every table this wipes is in BACKUP_TABLES, so the snapshot really does
   * restore what the wipe removed. The regression suite asserts that rather
   * than trusting it, because the two lists live apart and would drift.
   *
   * Uploaded files on disk are deliberately left alone. Their rows come back
   * on restore, and deleting the blobs would turn a reversible wipe into a
   * half-reversible one.
   */
  @Post('wipe-test-data')
  @Roles(UserRole.SUPER_ADMIN)
  async wipeTestData(
    @CurrentUser() user: any,
    @Body() body: WipeTestDataDto,
  ) {
    if (!WIPE_ENABLED()) {
      throw new ForbiddenException(
        'Test-data wipe is switched off. Set ALLOW_TEST_DATA_WIPE=true on the API, ' +
        'restart it, run the wipe, then remove the variable and restart again.',
      );
    }
    if (body?.confirm !== WIPE_CONFIRM_TOKEN) {
      throw new BadRequestException(
        `Confirmation required: send { confirm: '${WIPE_CONFIRM_TOKEN}' } to wipe test data.`,
      );
    }

    const who = user?.name || user?.email || 'unknown';
    let backup: any;
    let excel: any;
    try {
      backup = await this.dbManagerService.createBackup(`${who} (pre-wipe)`);
      excel = await this.dbManagerService.createExcelBackup(`${who} (pre-wipe)`);
    } catch (e: any) {
      this.logger.error(`Pre-wipe backup failed for ${who}: ${e?.message || e}`);
      throw new InternalServerErrorException(
        'The pre-wipe backup failed, so nothing was wiped. Check disk space and the backup folder, then try again.',
      );
    }

    this.logger.warn(`TEST-DATA WIPE by ${who} — snapshot ${backup?.filename}, excel ${excel?.filename}`);
    const result = await this.dbManagerService.wipeTransactionalData(body || {});
    return {
      ...result,
      backup: {
        snapshot: backup?.filename,
        excel: excel?.filename,
        rowCount: backup?.rowCount,
      },
    };
  }
}

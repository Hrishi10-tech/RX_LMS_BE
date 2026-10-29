import { Controller, Get, Logger, Req, ServiceUnavailableException, OnModuleInit } from '@nestjs/common';
import type { Request } from 'express';
import * as path from 'path';
import { Public } from '../common/decorators';
import { PrismaService } from '../prisma/prisma.service';
import { checkUploadsPersistence, refineWithAttachmentCount, type UploadsPersistence } from './uploads-persistence';
import { THROTTLE_MULTIPLIER } from '../common/config/throttle';
import { isBackupResultOk } from '../database/backup-alert-policy';

/**
 * What the throttler keys on, reported back to the caller.
 *
 * `ip` is the caller's own address, so this tells them nothing they did not
 * already know about themselves, and nothing at all about anybody else.
 */
const clientDiagnostics = (req: Request) => {
  const app = req.app as unknown as { get(name: string): unknown } | undefined;
  const trust = app?.get('trust proxy');
  return {
    // @nestjs/throttler keys on req.ips[0] when the proxy is trusted and
    // req.ip otherwise — the same resolution Express does here.
    ip: (req.ips && req.ips.length > 0 ? req.ips[0] : req.ip) ?? 'unknown',
    trustProxy: trust === false ? false : trust === true ? true : String(trust),
    // Presence only. The value can name intermediate hops, which is somebody
    // else's infrastructure and not this endpoint's business.
    forwardedFor: Boolean(req.headers['x-forwarded-for']),
  };
};

/**
 * Liveness + readiness for whatever is running the container.
 *
 * Without this, a deploy has no way to ask "is this process actually able to
 * serve?" and will route traffic at a container whose database connection is
 * dead — the app answers 200 on every page while every query 500s. The check
 * therefore touches the DATABASE rather than just returning ok: a process that
 * cannot reach Postgres is not ready, however alive it looks.
 *
 * Public by necessity — a health check that needs a login is a health check
 * the orchestrator cannot use. It exposes nothing about anyone else: a couple
 * of booleans, a duration, and the caller's own address back to them.
 */
@Controller('health')
export class HealthController implements OnModuleInit {
  private readonly logger = new Logger('UploadsPersistence');

  /**
   * Resolved once at boot, not per request: the probe WRITES a marker, and
   * doing that on every health check would mean a disk write per poll.
   */
  private uploads: UploadsPersistence = {
    state: 'unknown',
    survivedBoots: 0,
    message: 'not checked yet',
  };

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Answer the deploy question nobody could answer from the code: does
   * `uploads/` survive a restart?
   *
   * Runs once, at boot, and says so in the log where a deploy will show it.
   * See uploads-persistence.ts for why this is measured rather than read from
   * configuration.
   */
  async onModuleInit(): Promise<void> {
    // Files kept in S3 do not depend on this disk at all — say so, rather than
    // reporting on a directory that no longer holds them.
    if ((process.env.STORAGE_PROVIDER || 'local').toLowerCase() === 's3') {
      this.uploads = { state: 'object-storage', survivedBoots: 0, message: `uploaded files are stored in S3 bucket ${process.env.S3_BUCKET}${process.env.S3_PREFIX ? `, folder ${process.env.S3_PREFIX}` : ''}` };
      this.logger.log(this.uploads.message);
      return;
    }
    const root = path.resolve(process.env.LOCAL_STORAGE_ROOT || './uploads');
    let probe = checkUploadsPersistence(root);

    if (probe.state === 'unknown') {
      // A missing marker means "first boot" or "the volume was wiped", and the
      // filesystem cannot tell those apart. The database can: rows pointing at
      // files that are not there is the second case.
      try {
        const [receipts, indents] = await Promise.all([
          this.prisma.paymentReceipt.count(),
          this.prisma.indent.count({ where: { paymentReceiptPath: { not: null } } }),
        ]);
        probe = refineWithAttachmentCount(probe, receipts + indents);
      } catch {
        // Database not reachable yet — leave it 'unknown' rather than guess.
      }
    }

    this.uploads = probe;
    if (probe.state === 'ephemeral') this.logger.error(probe.message);
    else this.logger.log(probe.message);
  }

  /**
   * Off-site backup status, without naming anyone's infrastructure.
   *
   * `configured: false` means the hourly job is skipping every run and the
   * only copy of this database is the database.
   */
  private async backupStatus(): Promise<{
    configured: boolean;
    lastBackupAt: string | null;
    lastAttemptAt: string | null;
    lastResultOk: boolean | null;
    hoursSinceLastBackup: number | null;
    destinations: Record<'s3' | 'github', {
      enabled: boolean; lastSucceededAt: string | null;
      lastResultOk: boolean | null; hoursSinceLastSuccess: number | null;
    }> | null;
  }> {
    try {
      const cfg = await this.prisma.backupConfig.findFirst({
        select: {
          lastBackupAt: true, lastBackupSucceededAt: true, lastBackupResult: true,
          s3Enabled: true, s3LastSucceededAt: true, s3LastResult: true,
          githubEnabled: true, githubLastSucceededAt: true, githubLastResult: true,
        },
      });
      // Per destination: S3 and GitHub run independently, so "is the backup
      // healthy" has two answers. Booleans and times only — this endpoint is
      // public, so no bucket or repository names.
      const one = (enabled: boolean | undefined, okAt: Date | null | undefined, result: string | null | undefined) => ({
        enabled: !!enabled,
        lastSucceededAt: okAt ? okAt.toISOString() : null,
        lastResultOk: result ? isBackupResultOk(result) : null,
        hoursSinceLastSuccess: okAt ? Math.round((Date.now() - okAt.getTime()) / 3_600_000) : null,
      });
      const destinations = {
        s3: one(cfg?.s3Enabled, cfg?.s3LastSucceededAt, cfg?.s3LastResult),
        github: one(cfg?.githubEnabled, cfg?.githubLastSucceededAt, cfg?.githubLastResult),
      };
      const configured = destinations.s3.enabled || destinations.github.enabled;
      // Age is measured from the last SUCCESS. It used to be measured from
      // lastBackupAt, which failures stamp too, so a backup failing every hour
      // reported 0 hours since the last one — the freshness number read
      // healthiest precisely while nothing was being saved.
      const lastOk = cfg?.lastBackupSucceededAt ?? null;
      return {
        configured,
        lastBackupAt: lastOk ? lastOk.toISOString() : null,
        lastAttemptAt: cfg?.lastBackupAt ? cfg.lastBackupAt.toISOString() : null,
        // See isBackupResultOk — a loose pattern here read failures as success.
        lastResultOk: cfg?.lastBackupResult ? isBackupResultOk(cfg.lastBackupResult) : null,
        hoursSinceLastBackup: lastOk ? Math.round((Date.now() - lastOk.getTime()) / 3_600_000) : null,
        destinations,
      };
    } catch {
      // Never let a diagnostic break the health check itself.
      return { configured: false, lastBackupAt: null, lastAttemptAt: null, lastResultOk: null, hoursSinceLastBackup: null, destinations: null };
    }
  }

  @Public()
  @Get()
  async check(@Req() req: Request) {
    const startedAt = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
    } catch {
      // 503, not 500: "I am up but not ready", which is what a load balancer
      // needs to hear to keep traffic away until the database is back.
      throw new ServiceUnavailableException({ status: 'degraded', database: 'unreachable' });
    }
    return {
      status: 'ok',
      database: 'reachable',
      // Who the rate limiter thinks you are.
      //
      // Production showed no 429s under a flood and two explanations fitted:
      // a weakened multiplier, or the limiter unable to tell clients apart
      // behind Railway's proxy. Both were argued from the outside, neither
      // could be settled from the outside, and the wrong fix for the second
      // one — trusting `X-Forwarded-For` blindly — makes the limit spoofable
      // by anyone who sets a header, which is worse than no limit because it
      // looks like one.
      //
      // So the app reports what it sees. Call this twice:
      //   * `client.ip` the same both times, and not a private address
      //       -> the limiter can group your requests. Throttling works; if a
      //          flood still is not blocked, the ceiling is the problem.
      //   * `client.ip` CHANGING between calls
      //       -> every request looks like a new client and no per-IP limit can
      //          ever trip. This is the failure mode TRUST_PROXY fixes.
      //   * `trustProxy: true` with `forwardedFor: false`
      //       -> the header is trusted but absent, so `ip` is whatever the last
      //          hop claimed. Trust a named proxy address, not a boolean.
      client: clientDiagnostics(req),
      rateLimitMultiplier: THROTTLE_MULTIPLIER,
      // Is anything actually backing this database up?
      //
      // The off-site job runs hourly and reads its destination from the
      // BackupConfig TABLE, not from the environment — so it does not travel
      // with a deploy, and an instance nobody configured skips every tick
      // with a debug line nobody reads. The 6 October production copy holds
      // zero rows in that table, which means production has very likely never
      // backed itself up anywhere off the box.
      //
      // Coarse on purpose: whether it is on, and when it last worked. The
      // bucket name, repo and region stay out of a public endpoint.
      backup: await this.backupStatus(),
      // Surfaced so the answer is one curl away after a deploy, rather than
      // something to go and read in the container logs.
      uploads: this.uploads.state,
      uploadsDetail: this.uploads.message,
      uptimeSeconds: Math.round(process.uptime()),
      checkMs: Date.now() - startedAt,
    };
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { PrismaClient, UserRole } from '@prisma/client';
import { NotificationsService } from '../notifications';
import { SmtpService } from '../integrations';
import {
  Alert, Destination, DestinationState, deliver, failureAlert, recoveryAlert, stalenessAlert,
} from './backup-alert-policy';

const DESTINATIONS: Destination[] = ['S3', 'GITHUB'];

/**
 * Tells the super admins when an off-site destination stops working.
 *
 * Until this existed a failed backup told nobody. The failure was written to
 * one row and shown on one admin screen, which only helps someone already
 * looking — and the day you discover backups have been failing is, reliably,
 * the day you need one.
 *
 * Per destination: S3 failing while GitHub is fine is its own alert, with its
 * own throttle, so one healthy destination never masks a broken one.
 *
 * Deliberately thin: loads the row, asks backup-alert-policy, delivers. Every
 * decision lives in the policy module, tested without NestJS or a database.
 */
@Injectable()
export class BackupAlertService {
  private readonly logger = new Logger(BackupAlertService.name);

  constructor(
    private prisma: PrismaClient,
    private notifications: NotificationsService,
    private smtp: SmtpService,
  ) {}

  /** This destination's slice of the single BackupConfig row. */
  async load(destination: Destination): Promise<(DestinationState & { id: string }) | null> {
    const r = await this.prisma.backupConfig.findFirst();
    if (!r) return null;
    const s3 = destination === 'S3';
    return {
      id: r.id,
      destination,
      enabled: s3 ? r.s3Enabled : r.githubEnabled,
      configured: s3
        ? !!(r.s3EncryptedAccessKeyId && r.s3EncryptedSecretKey && r.s3Bucket && r.s3Region)
        : !!(r.githubEncryptedToken && r.githubRepo),
      lastAlertAt: s3 ? r.s3LastAlertAt : r.githubLastAlertAt,
      lastSucceededAt: s3 ? r.s3LastSucceededAt : r.githubLastSucceededAt,
      lastResult: s3 ? r.s3LastResult : r.githubLastResult,
      since: r.updatedAt,
    };
  }

  private async send(configId: string, destination: Destination, alert: Alert) {
    const admins = await this.prisma.user.findMany({
      where: { role: UserRole.SUPER_ADMIN, deletedAt: null, isActive: true },
      select: { id: true, email: true },
    });
    await deliver(admins, alert, {
      notify: (rows) => this.notifications.createManyNotifications(rows),
      mail: (to, subject, html) => this.smtp.sendMail({ to, subject, html }),
      warn: (m) => this.logger.warn(m),
    });
    // A recovery clears the throttle so the NEXT failure alerts at once,
    // instead of waiting out a window left over from the last outage.
    const at = alert.type === 'INFO' ? null : new Date();
    await this.prisma.backupConfig.update({
      where: { id: configId },
      data: destination === 'S3' ? { s3LastAlertAt: at } : { githubLastAlertAt: at },
    });
  }

  async onFailure(destination: Destination, error: string) {
    const s = await this.load(destination);
    const alert = s && failureAlert(s, error);
    if (s && alert) await this.send(s.id, destination, alert);
  }

  async onSuccess(destination: Destination) {
    const s = await this.load(destination);
    const alert = s && recoveryAlert(s);
    if (s && alert) await this.send(s.id, destination, alert);
  }

  /** The watchdog, for every destination. Never throws — logs per destination. */
  async checkStaleness() {
    for (const d of DESTINATIONS) {
      try {
        const s = await this.load(d);
        const alert = s && stalenessAlert(s);
        if (s && alert) await this.send(s.id, d, alert);
      } catch (e: any) {
        this.logger.warn(`Staleness check for ${d} failed: ${e?.message || e}`);
      }
    }
  }
}

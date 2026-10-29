import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as webpush from 'web-push';
import { isAllowedPushEndpoint } from './push-endpoint.util';

/** What a browser hands us after `registration.pushManager.subscribe()`. */
export interface BrowserSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/**
 * Web Push delivery.
 *
 * This is the piece that lets a notification reach someone whose LMS tab is
 * shut. The socket path only works while a tab is open and connected; Web Push
 * goes to the browser vendor's push service, which wakes the service worker.
 *
 * Entirely optional: with no VAPID keys configured the service disables itself
 * and every send is a no-op, so the app behaves exactly as before (in-page
 * popups while a tab is open). It never throws at a caller — a failed push must
 * not fail the business action that produced the notification.
 */
@Injectable()
export class PushService implements OnModuleInit {
  private readonly logger = new Logger(PushService.name);
  private enabled = false;

  constructor(private prisma: PrismaClient) {}

  onModuleInit(): void {
    const publicKey = (process.env.VAPID_PUBLIC_KEY || '').trim();
    const privateKey = (process.env.VAPID_PRIVATE_KEY || '').trim();
    const subject = (process.env.VAPID_SUBJECT || '').trim() || 'mailto:admin@example.com';
    if (!publicKey || !privateKey) {
      this.logger.log('Web Push disabled (no VAPID keys) — desktop popups will only fire while a tab is open.');
      return;
    }
    // The subject is the contact the push services use when this server
    // misbehaves; the placeholder reaches nobody, and some services throttle
    // senders whose contact looks fake. Not fatal — just say so in prod.
    if (process.env.NODE_ENV === 'production' && !(process.env.VAPID_SUBJECT || '').trim()) {
      this.logger.warn('VAPID_SUBJECT is not set — using the placeholder mailto:admin@example.com. Set it to a real contact (mailto: or https:).');
    }
    try {
      webpush.setVapidDetails(subject, publicKey, privateKey);
      this.enabled = true;
      this.logger.log('Web Push enabled — notifications can reach a closed browser.');
    } catch (e) {
      // A malformed key must not stop the app booting; just stay disabled.
      this.logger.error(`Web Push disabled — invalid VAPID config: ${(e as Error)?.message}`);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /** The public key the browser needs to subscribe. Empty string when disabled. */
  getPublicKey(): string {
    return this.enabled ? (process.env.VAPID_PUBLIC_KEY || '').trim() : '';
  }

  /**
   * Record (or refresh) a browser's subscription.
   *
   * Upsert on `endpoint`: browsers re-subscribe on their own schedule and hand
   * back the same endpoint, so inserting would accumulate duplicates and send
   * the same banner N times. The userId is updated too — the same browser can
   * be used by a different account after a re-login, and the old owner must
   * stop receiving that device's notifications.
   */
  async subscribe(userId: string, sub: BrowserSubscription, userAgent?: string): Promise<{ ok: true }> {
    await this.prisma.pushSubscription.upsert({
      where: { endpoint: sub.endpoint },
      update: { userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: userAgent?.slice(0, 255) },
      create: {
        userId,
        endpoint: sub.endpoint,
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
        userAgent: userAgent?.slice(0, 255),
      },
    });
    return { ok: true };
  }

  /** Forget one browser's subscription. Idempotent — unsubscribing twice is fine. */
  async unsubscribe(userId: string, endpoint: string): Promise<{ ok: true }> {
    await this.prisma.pushSubscription.deleteMany({ where: { endpoint, userId } });
    return { ok: true };
  }

  /**
   * Fan a payload out to every subscription belonging to these users.
   *
   * Best-effort and never throws. A 404/410 from the push service is the
   * documented signal that a subscription is permanently dead, so those rows are
   * deleted — otherwise the table grows forever and every send retries corpses.
   * 401/403 are treated the same way: the push service refuses that
   * subscription for THIS server's VAPID key, which is what happens to every
   * existing subscription after the keys are rotated. It never recovers, and
   * the browser re-subscribes with the new key on its next visit.
   * Any other failure is logged once and left alone (transient outage).
   */
  async sendToUsers(userIds: string[], payload: { title: string; body?: string; tag?: string; url?: string }): Promise<void> {
    if (!this.enabled) return;
    const ids = [...new Set(userIds)].filter(Boolean);
    if (ids.length === 0) return;

    try {
      // Only people who can still sign in. Recipient lists across the app are
      // built by role without an active filter, and nothing removed a browser's
      // subscription when its owner was deactivated — so a former employee's
      // personal Chrome kept receiving full indent details.
      const subs = await this.prisma.pushSubscription.findMany({
        where: { userId: { in: ids }, user: { isActive: true, deletedAt: null } },
        select: { id: true, endpoint: true, p256dh: true, auth: true },
      });
      if (subs.length === 0) return;

      const body = JSON.stringify(payload);
      const dead: string[] = [];

      // Rows stored before the endpoint allowlist existed may point anywhere;
      // never POST to those. Left in place rather than deleted — a browser
      // re-subscribing with a real endpoint simply adds its own row.
      const sendable = subs.filter((s) => isAllowedPushEndpoint(s.endpoint));
      if (sendable.length < subs.length) {
        this.logger.warn(`Skipped ${subs.length - sendable.length} push subscription(s) with a non push-service endpoint.`);
      }

      await Promise.all(
        sendable.map(async (s) => {
          try {
            await webpush.sendNotification(
              { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
              body,
              { TTL: 60 * 60 * 24 }, // deliverable for a day; a stale banner is worse than none
            );
          } catch (e: any) {
            const status = e?.statusCode;
            if (status === 404 || status === 410 || status === 401 || status === 403) dead.push(s.id);
            else this.logger.warn(`Push send failed (${status ?? 'no status'}): ${e?.message}`);
          }
        }),
      );

      if (dead.length > 0) {
        await this.prisma.pushSubscription.deleteMany({ where: { id: { in: dead } } });
        this.logger.debug(`Pruned ${dead.length} dead push subscription(s).`);
      }
    } catch (e) {
      this.logger.warn(`Push fan-out failed: ${(e as Error)?.message}`);
    }
  }
}

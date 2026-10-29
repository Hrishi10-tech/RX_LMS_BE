/**
 * When each off-site destination is due, when to alert about it, and what to
 * say — with no NestJS and no Prisma, so every rule is unit-tested directly.
 *
 * Same split as brevo-transport.ts and indent-approval-mode.ts: the decisions
 * live here as plain functions; the services load state, ask, and act.
 * Nothing in here can quietly depend on a database being up, which is the
 * property you want from the code that decides whether to tell someone the
 * backups have stopped.
 */

export type Destination = 'S3' | 'GITHUB';

/**
 * How often each destination runs, and how long without a success before it
 * counts as stopped.
 *
 * S3 hourly: it is the primary copy and storage there is cheap and prunable.
 * GitHub daily: git keeps every version it has ever held, so an hourly upload
 * grows the repository without bound even after retention removes the files
 * from the tree. Once a day keeps it a useful second copy instead of a
 * liability.
 *
 * Stale = one full cycle plus three hours of grace, so a single slow or failed
 * run is not an outage but three missed hours of S3, or a day and three hours
 * of GitHub, is.
 */
export const CADENCE: Record<Destination, { everyHours: number; staleAfterHours: number; label: string; name: string }> = {
  S3: { everyHours: 1, staleAfterHours: 3, label: 'every hour', name: 'S3' },
  GITHUB: { everyHours: 24, staleAfterHours: 27, label: 'once a day', name: 'GitHub' },
};

/** One alert, then a daily reminder — not one every hour of a long outage. */
const REMIND_EVERY_HOURS = 24;

/**
 * The one definition of "that backup worked".
 *
 * runBackup writes the literal 'OK' on success and the upstream error text on
 * failure. /api/health used to test /success|ok|complete/i instead, which
 * matches "ok" INSIDE failure messages — "Bad credentials: token expired",
 * "socket broken", "lookup failed" all read as success. An expired GitHub
 * token, the likeliest way this breaks, would have reported healthy forever.
 */
export const isBackupResultOk = (result: string | null | undefined) => result === 'OK';

export type DestinationState = {
  destination: Destination;
  /** Switched on by an operator. */
  enabled: boolean;
  /** Credentials saved. */
  configured: boolean;
  lastAlertAt: Date | null;
  lastSucceededAt: Date | null;
  lastResult: string | null;
  /** When the config was last saved — the clock for "never succeeded yet". */
  since: Date;
};

export type Alert = { title: string; message: string; type: 'WARNING' | 'INFO' };

const hoursSince = (d: Date | null, now: number) =>
  d ? (now - new Date(d).getTime()) / 3_600_000 : Infinity;

/**
 * "less than an hour ago" / "1 hour ago" / "30 hours ago". The first real alert
 * sent read "0 hour(s) ago" — accurate, and exactly the kind of line that
 * makes an operator doubt the rest of the message.
 */
export const ago = (hours: number) => {
  const h = Math.round(hours);
  if (hours < 1) return 'less than an hour ago';
  return `${h} hour${h === 1 ? '' : 's'} ago`;
};

/**
 * Should the hourly tick send to this destination?
 *
 * Measured from the last SUCCESS, so a failed daily GitHub run is retried on
 * the next hourly tick rather than waiting a whole day — the gap closes as
 * soon as whatever broke is fixed. The half-hour margin stops a daily run
 * drifting: a success at 02:00:05 would otherwise not be "24 hours old" at the
 * next day's 02:00:00 tick, slip to 03:00, and walk an hour later every day.
 */
export function isDue(s: Pick<DestinationState, 'destination' | 'lastSucceededAt'>, now = Date.now()): boolean {
  return hoursSince(s.lastSucceededAt, now) >= CADENCE[s.destination].everyHours - 0.5;
}

const dueForAlert = (s: DestinationState, now: number) =>
  hoursSince(s.lastAlertAt, now) >= REMIND_EVERY_HOURS;

/** Prefix of the failure recorded when the archive itself could not be built. */
export const ARCHIVE_FAILED = 'Could not build the archive';

const STILL_HAVE_OTHER =
  'If another destination is switched on, it is still taking copies — but this one has stopped.';

/** An upload to this destination threw. Throttled. */
export function failureAlert(s: DestinationState, error: string, now = Date.now()): Alert | null {
  if (!dueForAlert(s, now)) return null;
  const { name } = CADENCE[s.destination];
  const since = s.lastSucceededAt
    ? `The last successful backup to ${name} was ${ago(hoursSince(s.lastSucceededAt, now))}.`
    : `No backup to ${name} has ever succeeded.`;
  // Only point at the credentials when the upload is what failed. If the
  // backup file could not even be made on the server, the keys were never
  // used — sending people to re-enter them sent them the wrong way (26 Oct).
  const hint = error.startsWith(ARCHIVE_FAILED)
    ? 'The backup file could not be made on the server, so nothing was sent — the credentials are not the problem. Ask the developer for the backend log at that time.'
    : `Check the ${name} credentials under Database Manager → Off-site backup.`;
  return {
    type: 'WARNING',
    title: `Off-site backup to ${name} failed`,
    message: `The backup to ${name} failed: ${error}\n\n${since}\n\n${STILL_HAVE_OTHER}\n\n${hint}`,
  };
}

/** The first success after an alert. Silent otherwise. */
export function recoveryAlert(s: DestinationState): Alert | null {
  if (!s.lastAlertAt) return null;
  const { name } = CADENCE[s.destination];
  return {
    type: 'INFO',
    title: `Off-site backup to ${name} is working again`,
    message: `A backup to ${name} has just succeeded. No further action is needed.`,
  };
}

/**
 * The watchdog. Runs every hour whether or not the upload did, so it catches
 * the paths that never reach it — credentials half-cleared, a destination
 * turned off mid-config — which used to log at DEBUG and tell nobody.
 */
export function stalenessAlert(s: DestinationState, now = Date.now()): Alert | null {
  // Switched off on purpose is not an outage.
  if (!s.enabled) return null;
  const { name, label, staleAfterHours } = CADENCE[s.destination];
  // Never succeeded: measure from when it was configured, so a destination
  // saved ten minutes ago is not reported stale before its first run.
  const hours = hoursSince(s.lastSucceededAt ?? s.since, now);
  if (hours < staleAfterHours || !dueForAlert(s, now)) return null;
  return {
    type: 'WARNING',
    title: `Off-site backups to ${name} have stopped`,
    message:
      (s.lastSucceededAt
        ? `No backup to ${name} has succeeded in ${Math.round(hours)} hours. It is meant to run ${label}.`
        : `Backup to ${name} is switched on but has never succeeded.`) +
      (!s.configured
        ? `\n\nThe ${name} credentials are no longer saved, so the job cannot reach it at all.`
        : s.lastResult && !isBackupResultOk(s.lastResult)
          ? `\n\nLast error: ${s.lastResult}`
          : '\n\nThe hourly job may not be reaching the upload — check the credentials are still saved.') +
      `\n\n${STILL_HAVE_OTHER}`,
  };
}

/**
 * The message carries raw upstream error text — whatever GitHub or S3
 * answered — so it is escaped before going into an email body, never trusted
 * as markup.
 */
export const toHtml = (text: string) =>
  `<p>${text
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/\n\n/g, '</p><p>').replace(/\n/g, '<br>')}</p>`;

/**
 * Send an alert in-app to everyone, then by email best-effort.
 *
 * Email matters on production — an in-app notification reaches only someone
 * who logs in, and nobody may for days. But no mail transport is a normal
 * state for a deployment, so a mail failure is logged and must never stop
 * the in-app alert, which is sent FIRST for exactly that reason.
 */
export async function deliver(
  recipients: { id: string; email: string }[],
  alert: Alert,
  io: {
    notify: (rows: { userId: string; type: Alert['type']; title: string; message: string }[]) => Promise<unknown>;
    mail: (to: string, subject: string, html: string) => Promise<unknown>;
    warn: (msg: string) => void;
  },
): Promise<void> {
  if (recipients.length === 0) {
    io.warn(`No active super admin to alert: ${alert.title}`);
    return;
  }
  await io.notify(recipients.map((r) => ({ userId: r.id, type: alert.type, title: alert.title, message: alert.message })));
  const html = toHtml(alert.message);
  for (const r of recipients) {
    try {
      await io.mail(r.email, `[LMS] ${alert.title}`, html);
    } catch (e: any) {
      io.warn(`Backup alert email to ${r.email} not sent: ${e?.message || e}`);
    }
  }
}

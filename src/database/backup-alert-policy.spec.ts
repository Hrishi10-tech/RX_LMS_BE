import {
  CADENCE, DestinationState, ago as agoText, deliver, failureAlert, isBackupResultOk, isDue,
  recoveryAlert, stalenessAlert, toHtml,
} from './backup-alert-policy';

/**
 * S3 hourly, GitHub daily, each alerted on its own.
 *
 * Every case is a production situation rather than a mock count: an expired
 * token, a weekend outage, a daily run drifting later each day, one provider
 * failing while the other is fine.
 */
const NOW = Date.UTC(2026, 9, 22, 12);
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(NOW - hours * HOUR);
const state = (over: Partial<DestinationState> = {}): DestinationState => ({
  destination: 'S3',
  enabled: true,
  configured: true,
  lastAlertAt: null,
  lastSucceededAt: ago(1),
  lastResult: 'OK',
  since: ago(500),
  ...over,
});

describe('the schedule', () => {
  it('sends to S3 on every hourly tick', () => {
    expect(isDue({ destination: 'S3', lastSucceededAt: ago(1) }, NOW)).toBe(true);
    expect(isDue({ destination: 'S3', lastSucceededAt: ago(0.6) }, NOW)).toBe(true);
  });

  it('sends to GitHub once a day, not every hour', () => {
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: ago(1) }, NOW)).toBe(false);
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: ago(12) }, NOW)).toBe(false);
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: ago(24) }, NOW)).toBe(true);
  });

  it('does not let the daily run drift an hour later every day', () => {
    // A success that finished a few seconds after 02:00 is NOT quite 24h old
    // at the next day's 02:00:00 tick. Without the margin it would wait for
    // 03:00, then 04:00 the day after, walking round the clock.
    const finishedJustAfter = new Date(NOW - 24 * HOUR + 5_000);
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: finishedJustAfter }, NOW)).toBe(true);
  });

  it('retries a failed daily run on the next hourly tick, not tomorrow', () => {
    // Measured from the last SUCCESS: a GitHub run that failed an hour ago
    // still has a success 25h old, so it is due again now.
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: ago(25) }, NOW)).toBe(true);
  });

  it('sends to a destination that has never succeeded', () => {
    expect(isDue({ destination: 'GITHUB', lastSucceededAt: null }, NOW)).toBe(true);
    expect(isDue({ destination: 'S3', lastSucceededAt: null }, NOW)).toBe(true);
  });

  it('describes each schedule in words the screen can show', () => {
    expect(CADENCE.S3.label).toBe('every hour');
    expect(CADENCE.GITHUB.label).toBe('once a day');
  });
});

describe('a failed upload', () => {
  it('names the destination and carries the real error', () => {
    const a = failureAlert(state({ destination: 'GITHUB', lastSucceededAt: ago(30) }), 'Bad credentials', NOW);
    expect(a?.title).toBe('Off-site backup to GitHub failed');
    expect(a?.message).toContain('Bad credentials');
    expect(a?.message).toContain('was 30 hours ago');
  });

  it('sends people to the credentials only when the upload is what failed', () => {
    const upload = failureAlert(state({}), 'Access Denied', NOW);
    expect(upload?.message).toContain('Check the S3 credentials');
    // Production, 26 Oct: the file could not be built, the keys were never used.
    const build = failureAlert(state({}), 'Could not build the archive: tar failed (exit 2): lost+found', NOW);
    expect(build?.message).not.toContain('Check the S3 credentials');
    expect(build?.message).toContain('the credentials are not the problem');
  });

  it('does not repeat every hour — silent while an alert is under a day old', () => {
    expect(failureAlert(state({ lastAlertAt: ago(3) }), 'still broken', NOW)).toBeNull();
  });

  it('reminds again once a day has passed and it is still broken', () => {
    expect(failureAlert(state({ lastAlertAt: ago(25) }), 'still broken', NOW)).not.toBeNull();
  });

  it('says plainly when that destination has never worked', () => {
    expect(failureAlert(state({ lastSucceededAt: null }), 'AccessDenied', NOW)?.message)
      .toContain('No backup to S3 has ever succeeded');
  });
});

describe('how long ago, in words', () => {
  it('never says "0 hours ago" — the first real alert did', () => {
    expect(agoText(0.47)).toBe('less than an hour ago');
    expect(agoText(1)).toBe('1 hour ago');
    expect(agoText(30)).toBe('30 hours ago');
  });
});

describe('recovery', () => {
  it('announces itself only when somebody was alerted', () => {
    expect(recoveryAlert(state({ lastAlertAt: ago(2) }))?.title).toBe('Off-site backup to S3 is working again');
    expect(recoveryAlert(state({ lastAlertAt: null }))).toBeNull();
  });
});

describe('the watchdog', () => {
  it('holds each destination to ITS OWN schedule', () => {
    // Four hours without a success: an outage for hourly S3, routine for
    // daily GitHub. One threshold for both would either cry wolf about
    // GitHub every afternoon or miss S3 being down for most of a day.
    expect(stalenessAlert(state({ destination: 'S3', lastSucceededAt: ago(4) }), NOW)).not.toBeNull();
    expect(stalenessAlert(state({ destination: 'GITHUB', lastSucceededAt: ago(4) }), NOW)).toBeNull();
    expect(stalenessAlert(state({ destination: 'GITHUB', lastSucceededAt: ago(28) }), NOW)?.title)
      .toBe('Off-site backups to GitHub have stopped');
  });

  it('says what the schedule is meant to be', () => {
    expect(stalenessAlert(state({ destination: 'GITHUB', lastSucceededAt: ago(30) }), NOW)?.message)
      .toContain('It is meant to run once a day');
  });

  it('catches a destination switched on whose credentials have gone', () => {
    const a = stalenessAlert(state({ configured: false, lastSucceededAt: ago(10) }), NOW);
    expect(a?.message).toContain('credentials are no longer saved');
  });

  it('catches paths that never reach the upload — nothing has ever succeeded', () => {
    const a = stalenessAlert(state({ lastSucceededAt: null, lastResult: null, since: ago(10) }), NOW);
    expect(a?.message).toContain('has never succeeded');
  });

  it('includes the last error when there is one', () => {
    expect(stalenessAlert(state({ lastSucceededAt: ago(8), lastResult: 'socket broken' }), NOW)?.message)
      .toContain('Last error: socket broken');
  });

  it('does not call a just-configured destination stale before its first run', () => {
    expect(stalenessAlert(state({ lastSucceededAt: null, since: ago(0.2) }), NOW)).toBeNull();
  });

  it('is throttled like everything else', () => {
    expect(stalenessAlert(state({ lastSucceededAt: ago(9), lastAlertAt: ago(4) }), NOW)).toBeNull();
  });

  it('does not treat a destination switched off on purpose as an outage', () => {
    expect(stalenessAlert(state({ enabled: false, lastSucceededAt: ago(100) }), NOW)).toBeNull();
  });
});

describe('isBackupResultOk', () => {
  it('accepts only the literal success marker', () => {
    expect(isBackupResultOk('OK')).toBe(true);
  });

  it('never reads a failure as success because it happens to contain "ok"', () => {
    // Every one of these was reported healthy by the old /success|ok|complete/i.
    for (const failure of [
      'Bad credentials: token expired',
      'Request failed: socket broken',
      'getaddrinfo ENOTFOUND lookup failed',
      'Upload incomplete',
    ]) {
      expect(isBackupResultOk(failure)).toBe(false);
    }
  });

  it('treats no result as not-ok, not as success', () => {
    expect(isBackupResultOk(null)).toBe(false);
    expect(isBackupResultOk(undefined)).toBe(false);
  });
});

describe('delivery', () => {
  const alert = { type: 'WARNING' as const, title: 'Off-site backup to S3 failed', message: 'x' };
  const admins = [{ id: 'a', email: 'a@x.test' }, { id: 'b', email: 'b@x.test' }];

  it('a mail failure never blocks the in-app alert', async () => {
    // No mail transport is a normal production state; it must not swallow
    // the one alert that still gets through.
    const notified: any[] = [];
    const warnings: string[] = [];
    await deliver(admins, alert, {
      notify: async (rows) => { notified.push(...rows); },
      mail: async () => { throw new Error('Email service is not configured.'); },
      warn: (m) => warnings.push(m),
    });
    expect(notified.map((r) => r.userId)).toEqual(['a', 'b']);
    expect(warnings).toHaveLength(2);
  });

  it('sends in-app BEFORE email, so a hanging mail server cannot delay it', async () => {
    const order: string[] = [];
    await deliver(admins.slice(0, 1), alert, {
      notify: async () => { order.push('notify'); },
      mail: async () => { order.push('mail'); },
      warn: () => {},
    });
    expect(order).toEqual(['notify', 'mail']);
  });

  it('warns rather than failing when there is nobody to tell', async () => {
    const warnings: string[] = [];
    await deliver([], alert, { notify: async () => {}, mail: async () => {}, warn: (m) => warnings.push(m) });
    expect(warnings[0]).toContain('No active super admin');
  });
});

it('escapes the upstream error before it goes into an email', () => {
  const html = toHtml('<script>alert(1)</script>');
  expect(html).not.toContain('<script>');
  expect(html).toContain('&lt;script&gt;');
});

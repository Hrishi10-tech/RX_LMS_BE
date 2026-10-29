import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

/**
 * Every `@Throttle` ceiling goes through `limitFor()`.
 *
 * `throttle.ts` says the ceilings are "declared once, here, so the test
 * environment cannot drift away from what production actually enforces".
 * That was aspirational: 25 of the 29 decorators wrote their numbers inline,
 * so `THROTTLE_MULTIPLIER` — which exists precisely so an automated run does
 * not trip limits built for people — silently did nothing on those routes.
 *
 * The cost was not theoretical either. A permission-matrix run stalled for ten
 * minutes on `POST /platform-credentials/change-password` (limit 3/min, a
 * literal) and left 29 route/role pairs unreadable behind 429s. That is the
 * same shape as the flakiness the multiplier was written to prevent: a 429 is
 * indistinguishable from a real failure unless you go and look.
 *
 * A literal is never *less* safe in production — the multiplier is 1 there, so
 * both forms give the same number — which is exactly why this drifts without
 * anyone noticing. Hence a test rather than a comment.
 */
describe('@Throttle ceilings', () => {
  const SRC = join(process.cwd(), 'src');

  const controllers = (dir: string): string[] =>
    readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return controllers(full);
      return full.endsWith('.controller.ts') || full.endsWith('app.module.ts') ? [full] : [];
    });

  it('never hard-code a limit, so THROTTLE_MULTIPLIER reaches every route', () => {
    const offenders: string[] = [];

    for (const file of controllers(SRC)) {
      readFileSync(file, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          // Only the decorator, and only the global buckets in app.module.
          const isCeiling = line.includes('@Throttle(') || /\bname:\s*'(short|default)'/.test(line);
          if (!isCeiling) return;
          // `limit: 12` is the drift; `limit: limitFor(12)` is the fix.
          if (/\blimit:\s*\d/.test(line)) {
            offenders.push(`${file.slice(SRC.length + 1)}:${i + 1}  ${line.trim()}`);
          }
        });
    }

    // Thrown rather than asserted so the failure names every offending line.
    // (Jest's `expect` takes one argument — the second-argument message form
    // is Playwright's, and silently fails the test with "Expect takes at most
    // one argument" instead of reporting what it found.)
    if (offenders.length > 0) {
      throw new Error(
        `${offenders.length} @Throttle ceiling(s) bypass limitFor(), so THROTTLE_MULTIPLIER `
          + 'cannot lift them for an automated run and the suite will take scattered 429s '
          + `on those routes:\n  ${offenders.join('\n  ')}`,
      );
    }
    expect(offenders).toEqual([]);
  });
});

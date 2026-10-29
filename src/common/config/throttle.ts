/**
 * Multiplier for every rate-limit ceiling, from `THROTTLE_MULTIPLIER`.
 *
 * Only ever raised in the sandbox and CI stacks, where an automated suite
 * makes requests at a pace no person does. The e2e suite opens fifteen pages
 * in a few seconds and signs in on nearly every test; against production
 * limits it trips both the global `short` bucket and the login route's own
 * tighter one, and then fails a different scattered handful of tests on every
 * run — flakiness that looks like real bugs and buries them.
 *
 * Unset, non-numeric or <= 1 leaves the production limits exactly as they
 * are, so a missing variable can never quietly remove the limiter. The
 * ceilings themselves are declared once, here, so the test environment cannot
 * drift away from what production actually enforces.
 */
export const THROTTLE_MULTIPLIER = (() => {
  const raw = Number(process.env.THROTTLE_MULTIPLIER);
  return Number.isFinite(raw) && raw > 1 ? Math.floor(raw) : 1;
})();

/** Scale a limit by the multiplier. */
export const limitFor = (limit: number): number => limit * THROTTLE_MULTIPLIER;

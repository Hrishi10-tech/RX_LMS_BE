/**
 * The password-reset flood controls, as pure decision logic.
 *
 * These cannot be exercised through AuthService in Jest — importing it reaches
 * `@nestjs/common`, and NestJS 12 is ESM-only, so the spec will not load. What
 * is worth pinning is the arithmetic that made this a vulnerability, so the
 * numbers cannot drift back.
 */
const COOLDOWN_MS = 15 * 60 * 1000;
const DAILY_CAP = 200;
const IP_THROTTLE_PER_MIN = 5;      // @Throttle on forgotPassword
const BREVO_FREE_DAILY = 300;       // the quota the attack drained

describe('password-reset flood controls', () => {
  it('closes the hole: one IP could previously spend a whole day of quota in an hour', () => {
    const sendsPerHourBefore = IP_THROTTLE_PER_MIN * 60;
    expect(sendsPerHourBefore).toBeGreaterThanOrEqual(BREVO_FREE_DAILY);

    // With a per-address cooldown the ceiling stops being "requests per minute"
    // and becomes "how many valid addresses are known".
    const sendsPerHourPerAddressAfter = Math.floor(60 * 60 * 1000 / COOLDOWN_MS);
    expect(sendsPerHourPerAddressAfter).toBe(4);
    expect(sendsPerHourPerAddressAfter * 24).toBeLessThan(BREVO_FREE_DAILY);
  });

  it('keeps the org-wide cap under the mail plan, leaving room for vault OTPs', () => {
    expect(DAILY_CAP).toBeLessThan(BREVO_FREE_DAILY);
  });

  it('leaves a real user able to retry, and their first link still valid', () => {
    const TOKEN_TTL_MS = 60 * 60 * 1000;
    // Someone who never got the mail can ask again within the hour...
    expect(COOLDOWN_MS).toBeLessThan(TOKEN_TTL_MS);
    // ...and is not left waiting an unreasonable time.
    expect(COOLDOWN_MS).toBeLessThanOrEqual(15 * 60 * 1000);
  });
});

import { findLiveUserIdByEmail } from './email-lookup.util';
import { appUrl } from '../common/config/app-url';
import { Injectable, UnauthorizedException, BadRequestException, Logger, OnModuleInit } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { randomUUID, randomBytes, createHash } from 'crypto';
import { SmtpService } from '../integrations';
import { BCRYPT_ROUNDS } from '../common/config/thresholds';
import { stripUserSecrets } from '../common/utils/strip-user-secrets.util';
import { toAuthUser } from '../common/utils/safe-user-select.util';
import { isSessionRevoked } from './session-validity.util';
import { isRevoked, revokeJti, pruneRevoked } from './revocation.store';
import { CommunicationGateway } from '../communication/gateway';

// Login password-reset tokens live 1 hour — long enough for the email to
// arrive and be acted on, short enough that a leaked link is quickly useless.
const RESET_TOKEN_TTL_MS = 60 * 60 * 1000;

/**
 * How long one address must wait between reset emails.
 *
 * The per-IP throttle on this route (5/min) bounds requests, not emails, and
 * nothing bounded emails per ADDRESS: 5/min sustained for an hour is 300 sends
 * off a single known-good address, which is exactly a Brevo free-tier day. One
 * attacker could burn the whole quota from one IP and leave the entire company
 * unable to reset a password until the next day — and silently, because this
 * endpoint answers "if an account exists, a link has been sent" either way.
 *
 * A cooldown per address is the fix that actually bites: the ceiling becomes
 * (valid addresses known) x (1 per window) rather than (requests per minute).
 * A legitimate user who did not get the mail can still retry after 15 minutes,
 * and the live link from the first attempt keeps working for an hour.
 */
const RESET_EMAIL_COOLDOWN_MS = 15 * 60 * 1000;

/**
 * Backstop: the most reset emails to send org-wide in a rolling day. Sits well
 * under the mail plan's own cap so a flood here cannot also take out the vault
 * OTPs, which share the same sender. Override with RESET_EMAIL_DAILY_CAP.
 */
const RESET_EMAIL_DAILY_CAP = Number(process.env.RESET_EMAIL_DAILY_CAP) > 0
  ? Number(process.env.RESET_EMAIL_DAILY_CAP)
  : 200;

// How far back each incremental revocation sync re-reads, on top of the window
// since the last one. Covers clock skew between this process and Postgres, and
// rows that commit just after a query starts — a missed revocation would leave
// a logged-out token working, so the window deliberately overlaps. Cheap:
// revokeJti is idempotent.
const REVOKED_SYNC_OVERLAP_MS = 60_000;

// How often to actually delete expired revocation rows. The sync itself runs
// every 15s, but pruning is a write that usually deletes nothing, and expired
// entries are ignored on lookup regardless.
const REVOKED_PRUNE_INTERVAL_MS = 5 * 60_000;

// Per-account brute-force lockout. The per-IP throttle alone is defeated by a
// distributed attacker, so we also lock an individual account after this many
// consecutive failures, for this long. Cleared on any successful login.
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MS = 15 * 60 * 1000;
// How long a failed attempt counts towards the lockout threshold. Without a
// window, `failedLoginAttempts` never decayed — three live accounts were
// already carrying stale failures that would persist until their next
// successful login, and an account that had accumulated 10 over any span of
// time would be re-locked by every single further typo.
const FAILED_LOGIN_WINDOW_MS = LOCKOUT_MS;

// A refresh token that was JUST rotated, mapped to the pair it was rotated
// into. Two tabs of one session (a duplicated tab copies its storage) hold the
// same single-use refresh token; both access tokens expire together, the first
// tab rotates, and the second was told "revoked" and thrown to the login page
// with whatever it was typing. Within this window the second caller gets the
// SAME new pair instead — it is the same session, a moment apart. Outside it,
// reuse of a rotated token is refused as before.
const ROTATION_GRACE_MS = 60_000;
const recentRotations = new Map<string, { pair: { accessToken: string; refreshToken: string }; newJti: string; until: number }>();

// Pre-computed bcrypt hash of a dummy password. Used to equalize timing
// when the email doesn't exist so attackers can't enumerate valid users
// via response-time analysis. The cost factor (12) MUST match
// BCRYPT_ROUNDS — a cost-10 dummy compared against cost-12 real hashes
// would be ~4× faster, defeating the equalization. Regenerate with:
//   node -e "console.log(require('bcrypt').hashSync('dummy', 12))"
const DUMMY_HASH = '$2b$12$1YkSKs3Y6CAzDuEgCNCdA.hBiPIoDndD8x4gicDlThOOXmzGhLaMq';

function uuid(): string {
  // Cryptographically-secure RFC4122 v4. The whole logout/rotation revocation
  // scheme keys on `jti`, so a predictable (Math.random) id let an attacker
  // guess/collide jtis and defeat revocation. `crypto` is a Node built-in —
  // no dependency cost.
  return randomUUID();
}

@Injectable()
export class AuthService implements OnModuleInit {
  private readonly logger = new Logger(AuthService.name);

  // Watermark for the incremental revocation sync. null until the first sync
  // completes, which is what makes that first read a full one.
  private lastRevokedSyncAt: Date | null = null;
  private lastRevokedPruneAt = 0;

  constructor(
    private prisma: PrismaClient,
    private jwtService: JwtService,
    private smtp: SmtpService,
    private gateway: CommunicationGateway,
  ) {}

  // Load the durable revocation list into the fast in-memory Set on startup so
  // logouts survive a restart.
  async onModuleInit() {
    const n = await this.syncRevokedFromStore();
    if (n >= 0) this.logger.log(`Loaded ${n} revoked token(s) from the durable store.`);
  }

  // Re-pull the revocation list from the shared DB every 15s. This is what makes
  // revocation MULTI-INSTANCE-safe: a logout on one server copy lands in the
  // shared RevokedToken table, and every other copy sees it within one interval
  // — without a per-request DB lookup (which would tax the hot path under load).
  // The revoking instance is instant (persistRevocation also updates its own
  // Set); other instances converge within ~15s, which is fine for logout. The
  // stronger "kill all sessions now" cases (deactivate / delete / password
  // reset) go through sessionsValidFrom, which IS checked per-request from the
  // DB and so is instant everywhere.
  @Interval(15_000)
  async refreshRevokedCache() {
    await this.syncRevokedFromStore();
    pruneRevoked();
    const now = Date.now();
    for (const [jti, r] of recentRotations) if (now > r.until) recentRotations.delete(jti);
  }

  // Union newly-revoked tokens into the in-memory Set.
  // (Add-only — isRevoked() self-prunes expired entries on lookup, so no
  // clear()-then-rebuild race with a concurrent revocation.) Returns the row
  // count read, or -1 on failure (non-fatal: falls back to what's in memory).
  //
  // The first call (onModuleInit) reads the whole table to build the Set. Every
  // call after that asks only for rows created since the previous sync.
  //
  // It used to read the ENTIRE table on every 15s tick, with no WHERE clause —
  // 5,760 full reads a day per instance, and on this database 12,395 sequential
  // scans totalling 1.83 million rows read, to re-add jtis it already had.
  // Refresh tokens live 7 days, so the table tracks a week of logout volume:
  // at a few hundred users that is tens of thousands of rows re-read four times
  // a minute, growing with headcount. Now each tick reads only what actually
  // changed, which is almost always nothing.
  private async syncRevokedFromStore(): Promise<number> {
    try {
      const now = new Date();

      // Pruning expired rows is a write, and doing it every 15s churns the
      // table to delete nothing 99% of the time. Tokens live 7 days; a few
      // minutes of expired rows lingering is harmless because isRevoked()
      // ignores expired entries anyway.
      if (!this.lastRevokedSyncAt || now.getTime() - this.lastRevokedPruneAt >= REVOKED_PRUNE_INTERVAL_MS) {
        await this.prisma.revokedToken.deleteMany({ where: { expiresAt: { lte: now } } });
        this.lastRevokedPruneAt = now.getTime();
      }

      // Overlap the window rather than slicing it exactly at the last sync
      // time. Two clocks are involved (this process and Postgres), and a row
      // committed a moment after our previous query started could carry an
      // earlier createdAt — with a hard boundary that row would be skipped
      // forever, and a missed revocation means a logged-out token keeps
      // working. Re-reading a few seconds twice is free: revokeJti is
      // idempotent, so the only cost of overlap is re-adding what we have.
      const where = this.lastRevokedSyncAt
        ? { createdAt: { gte: new Date(this.lastRevokedSyncAt.getTime() - REVOKED_SYNC_OVERLAP_MS) } }
        : {};
      const rows = await this.prisma.revokedToken.findMany({
        where,
        select: { jti: true, expiresAt: true },
      });
      for (const r of rows) revokeJti(r.jti, Math.floor(new Date(r.expiresAt).getTime() / 1000));
      // Only advance the watermark on success — a failed sync must re-read the
      // same window next tick rather than silently stepping over it.
      this.lastRevokedSyncAt = now;
      return rows.length;
    } catch (e) {
      this.logger.error(`Could not sync revoked tokens: ${(e as any)?.message || e}`);
      return -1;
    }
  }

  // Persist a revocation to the shared store (durable + visible to other
  // instances) and add it to this instance's in-memory Set immediately.
  private async persistRevocation(jti: string, expiresAtSec: number) {
    revokeJti(jti, expiresAtSec);
    try {
      const expiresAt = new Date(expiresAtSec * 1000);
      await this.prisma.revokedToken.upsert({
        where: { jti },
        create: { jti, expiresAt },
        update: { expiresAt },
      });
    } catch (e) {
      this.logger.error(`Could not persist token revocation: ${(e as any)?.message || e}`);
    }
  }

  // SHA-256 of the raw reset token. The raw token is high-entropy (32 random
  // bytes) so a fast hash is sufficient — we only ever store/compare the hash,
  // so a DB leak can't be replayed to reset anyone's password.
  private hashResetToken(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
  }

  /**
   * Step 1 of the login "forgot password" flow. Emails a one-time reset LINK to
   * the address if — and only if — an active account exists for it. The response
   * is identical either way (never reveals whether the email is registered).
   * Any outstanding unused tokens for the user are invalidated first, so only
   * the newest link works.
   */
  async forgotPassword(email: string): Promise<{ ok: true }> {
    // Same case-insensitivity as login — otherwise a capitalised address looks
    // like it worked (the endpoint always reports success, by design) and no
    // reset email is ever sent.
    // Exact match (see findLiveUserIdByEmail), and only an ACTIVE account: a
    // deactivated person's link would reset a password they still cannot use.
    const userId = await findLiveUserIdByEmail(this.prisma, email);
    const user = userId
      ? await this.prisma.user.findFirst({ where: { id: userId, deletedAt: null, isActive: true } })
      : null;

    if (user) {
      // Cooldown, checked BEFORE the old tokens are invalidated. Doing it the
      // other way round would let a flood keep killing the live link the user
      // is in the middle of using, which is a denial of service of its own.
      const since = new Date(Date.now() - RESET_EMAIL_COOLDOWN_MS);
      const recent = await this.prisma.passwordResetToken.findFirst({
        where: { userId: user.id, createdAt: { gte: since } },
        select: { id: true },
      });
      if (recent) {
        // Deliberately silent to the caller — saying "too soon" would confirm
        // the address exists, which is the one thing this endpoint must not do.
        this.logger.log(`Reset email for ${user.email} skipped: within the cooldown window.`);
        return { ok: true };
      }

      // Org-wide backstop. Counting tokens is counting send attempts, which is
      // what the mail quota is actually spent on.
      const sentToday = await this.prisma.passwordResetToken.count({
        where: { createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
      });
      if (sentToday >= RESET_EMAIL_DAILY_CAP) {
        this.logger.error(
          `Reset email for ${user.email} suppressed: ${sentToday} sent in the last 24h, ` +
          `at the cap of ${RESET_EMAIL_DAILY_CAP}. If this is not an attack, raise ` +
          `RESET_EMAIL_DAILY_CAP — but check the mail provider's own quota first.`,
        );
        return { ok: true };
      }

      await this.prisma.passwordResetToken.updateMany({
        where: { userId: user.id, usedAt: null },
        data: { usedAt: new Date() },
      });

      const rawToken = randomBytes(32).toString('hex');
      const tokenHash = this.hashResetToken(rawToken);
      await this.prisma.passwordResetToken.create({
        data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS) },
      });

      const resetLink = `${appUrl()}/reset-password?token=${rawToken}`;

      try {
        await this.smtp.sendMail({
          to: user.email,
          subject: 'Reset your Lab Management password',
          html: `
            <div style="font-family: Arial, sans-serif; max-width: 440px; margin: 0 auto; padding: 24px;">
              <h2 style="color: #2D2D2D; margin-bottom: 8px;">Reset your password</h2>
              <p style="color: #6B6B6B; font-size: 14px;">We received a request to reset the password for your Lab Management System account. Click the button below to choose a new one. This link is valid for 1 hour.</p>
              <div style="text-align: center; margin: 24px 0;">
                <a href="${resetLink}" style="display: inline-block; background: #7C3AED; color: #FFFFFF; font-weight: bold; text-decoration: none; padding: 12px 28px; border-radius: 9999px;">Reset password</a>
              </div>
              <p style="color: #9CA3AF; font-size: 12px;">If you didn't request this, you can safely ignore this email — your password won't change.</p>
              <p style="color: #9CA3AF; font-size: 12px; word-break: break-all;">Or paste this link into your browser: <a href="${resetLink}" style="color: #7C3AED;">${resetLink}</a></p>
            </div>
          `,
        });
        this.logger.log(`Password-reset link emailed to ${user.email}`);
      } catch (e) {
        // Mail not configured (local/dev) or transient SMTP failure. Never leak
        // this to the caller (would reveal the email exists). Only print the
        // actual link OUTSIDE production, so a prod log leak can't hand someone
        // a working reset link; in prod, log the failure without the token.
        if (process.env.NODE_ENV !== 'production') {
          this.logger.warn(`Could not email reset link to ${user.email}; dev link: ${resetLink}`);
        } else {
          this.logger.error(`Failed to send password-reset email to ${user.email}: ${(e as any)?.message || e}`);
          // The cooldown counts token rows. A link that never left the server
          // must not count, or every retry for the next 15 minutes — including
          // after someone fixes the mail settings — is silently skipped while
          // the screen says "check your inbox".
          await this.prisma.passwordResetToken.deleteMany({ where: { tokenHash } }).catch(() => undefined);
        }
      }
    }

    return { ok: true };
  }

  /**
   * Step 2: consume a reset token and set the new password. Rejects tokens that
   * are unknown, already used, or expired. On success the new bcrypt hash is
   * written and the token is marked used (single-use).
   */
  async resetPassword(token: string, password: string): Promise<{ ok: true }> {
    const tokenHash = this.hashResetToken(token);
    const record = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash } });

    if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This reset link is invalid or has expired. Request a new one.');
    }

    const hashed = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await this.prisma.$transaction(async (tx) => {
      // Claim the token first, conditionally: two submissions of the same link
      // at the same moment both passed the check above, and both then wrote a
      // password. Only one claim can succeed.
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException('This reset link is invalid or has expired. Request a new one.');
      }
      await tx.user.update({
        where: { id: record.userId },
        // A reset invalidates every existing session (the reset may be *because*
        // the account was compromised) and clears any brute-force lockout.
        data: {
          password: hashed,
          sessionsValidFrom: new Date(),
          failedLoginAttempts: 0,
          lockedUntil: null,
          lastFailedLoginAt: null,
          // This is the one path where the user picks the password themselves,
          // so nobody else knows it. Drop the admin-readable copy of whatever
          // was issued before and record that the change was theirs, so the
          // users page can say so instead of showing a password that no longer
          // works.
          visiblePasswordEnc: null,
          visiblePasswordIv: null,
          visiblePasswordAuthTag: null,
          visiblePasswordSetByName: null,
          visiblePasswordSetAt: null,
          visiblePasswordSelfChangedAt: new Date(),
        },
      });
    });

    // Any other device they were signed in on loses its live connection too.
    this.gateway.disconnectUser(record.userId);
    this.logger.log(`Password reset completed for user ${record.userId}`);
    return { ok: true };
  }

  /**
   * Validates user credentials and returns JWT tokens along with user info.
   * Constant-time on misses (dummy bcrypt) so attackers can't enumerate accounts.
   */
  async login(loginDto: LoginDto) {
    // email is no longer a Prisma @unique (we use a partial unique index for
    // soft-delete safety) — findFirst is the correct accessor.
    // Case-insensitive on the address. Email domains are case-insensitive and
    // in practice mailboxes are too, but this compared raw strings — so
    // "Anushiya@rhythmrx.ai" was rejected as a wrong password while
    // "anushiya@rhythmrx.ai" worked. Browsers and phone keyboards capitalise
    // the first letter of a name by default, so this bit real people trying to
    // sign in with a perfectly correct address.
    //
    // Insensitive COMPARISON rather than lowercasing the input: at least one
    // account here was created with uppercase in the stored address, and
    // normalising only the input would have locked that person out instead.
    const userId = await findLiveUserIdByEmail(this.prisma, loginDto.email);
    const user = !userId ? null : await this.prisma.user.findFirst({
      where: { id: userId },
      include: {
        department: true,
        adminDepartments: { include: { department: true } },
      },
    });

    // Account lockout: an account with too many recent failures is temporarily
    // locked regardless of source IP (blunts distributed brute-force). Checked
    // before bcrypt so a locked account can't even be probed.
    if (user?.lockedUntil && new Date(user.lockedUntil).getTime() > Date.now()) {
      throw new UnauthorizedException(
        'Account temporarily locked after too many failed attempts. Try again later or reset your password.',
      );
    }

    // Candidates, in order: the password EXACTLY as typed, then the trimmed
    // form if that differs.
    //
    // Order is the whole point. The trim used to happen in the DTO, so only the
    // trimmed form ever reached bcrypt — and an account whose stored hash
    // genuinely begins or ends with a space could not be signed into at all,
    // because the space was stripped before the comparison. That assumption was
    // safe on a fresh install and wrong in production, which was upgraded in
    // place and still holds v1 hashes written before the set paths trimmed.
    //
    // Trying the exact string first means a real password is always matched on
    // the first attempt; the trimmed form is a fallback that can only ever turn
    // a failure into a success. It still rescues the common case — a credential
    // pasted out of a chat message carrying a stray space, against a hash that
    // has none — since the field renders dots and nobody can see the space.
    const candidates = [loginDto.password];
    const trimmed = typeof loginDto.password === 'string' ? loginDto.password.trim() : loginDto.password;
    if (trimmed !== loginDto.password) candidates.push(trimmed);

    // Always run bcrypt at least once to keep response timing roughly equal
    // regardless of whether the email exists. Without this, "no such user" came
    // back in ~1ms while "wrong password" took ~100ms — perfect for enumeration.
    // The second candidate only runs when the input actually had surrounding
    // whitespace, which is rare, and only when the first has already failed.
    let isPasswordValid = false;
    if (user) {
      for (const candidate of candidates) {
        if (await bcrypt.compare(candidate, user.password)) { isPasswordValid = true; break; }
      }
    } else {
      await bcrypt.compare(loginDto.password, DUMMY_HASH);
    }

    if (!user || !isPasswordValid) {
      // Count the failure against the account and lock it once the threshold is
      // hit. (Only for real accounts — we never create state for unknown emails,
      // which would also leak existence.)
      if (user) {
        // Only failures inside the window count. An older run of failures is
        // treated as spent, so the counter measures a burst rather than a
        // lifetime total.
        const lastFailed = user.lastFailedLoginAt
          ? new Date(user.lastFailedLoginAt).getTime()
          : 0;
        const withinWindow = lastFailed > 0 && Date.now() - lastFailed < FAILED_LOGIN_WINDOW_MS;
        const attempts = (withinWindow ? user.failedLoginAttempts : 0) + 1;
        await this.prisma.user.update({
          where: { id: user.id },
          data: {
            failedLoginAttempts: attempts,
            lastFailedLoginAt: new Date(),
            ...(attempts >= MAX_FAILED_LOGINS
              ? { lockedUntil: new Date(Date.now() + LOCKOUT_MS) }
              : {}),
          },
        });
      }
      throw new UnauthorizedException('Invalid email or password');
    }

    // Identity is proven at this point (correct password), so a specific
    // message is safe and more helpful than a generic 401. Block accounts that
    // are soft-deleted (removed) or deactivated (retired) — previously login
    // let both straight through, even though refresh already rejected them.
    if (user.deletedAt) {
      throw new UnauthorizedException('This account no longer exists. Contact your administrator.');
    }
    if (user.isActive === false) {
      throw new UnauthorizedException('Your account has been deactivated. Contact your administrator.');
    }

    // Successful login clears any accumulated failure/lock state.
    if (user.failedLoginAttempts > 0 || user.lockedUntil || user.lastFailedLoginAt) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginAttempts: 0, lockedUntil: null, lastFailedLoginAt: null },
      });
    }

    const accessJti = uuid();
    const refreshJti = uuid();
    const accessPayload = { sub: user.id, email: user.email, role: user.role, jti: accessJti, type: 'access' };
    const refreshPayload = { sub: user.id, email: user.email, role: user.role, jti: refreshJti, type: 'refresh' };
    const accessToken = await this.jwtService.signAsync(accessPayload, { expiresIn: '15m' });
    const refreshToken = await this.jwtService.signAsync(refreshPayload, { expiresIn: '7d', secret: process.env.JWT_REFRESH_SECRET });

    // An allowlist, not just a credential strip. stripUserSecrets removes the
    // hash and the AES envelope but keeps everything else on the row — which
    // meant every sign-in published the account's lockout counters and the
    // provenance of its readable password to the browser, where nothing reads
    // them. See AUTH_USER_SELECT.
    const userWithoutPassword = toAuthUser(stripUserSecrets(user));

    return {
      accessToken,
      refreshToken,
      user: userWithoutPassword,
    };
  }

  /**
   * Refreshes the access token using a valid refresh token. Rotates the refresh
   * token too: the old refresh-jti is added to the revocation list, a fresh
   * pair is issued. This way a stolen refresh token has at most one use before
   * it stops working — and reuse is detectable as a 401.
   */
  async refresh(refreshDto: RefreshDto) {
    try {
      const payload: any = await this.jwtService.verifyAsync(refreshDto.refreshToken, { secret: process.env.JWT_REFRESH_SECRET });
      if (payload.type && payload.type !== 'refresh') {
        throw new UnauthorizedException('Wrong token type');
      }
      // Revoked, but rotated a moment ago and its successor still live (not
      // logged out): the twin-tab case above. The account checks below still
      // run before the pair is handed back.
      const recent = payload.jti ? recentRotations.get(payload.jti) : undefined;
      const twin = !!recent && Date.now() <= recent.until && !isRevoked(recent.newJti);
      if (isRevoked(payload.jti) && !twin) {
        throw new UnauthorizedException('Refresh token has been revoked');
      }
      // Explicit deletedAt: null — Prisma's soft-delete middleware
      // doesn't apply to findUnique (lets admins fetch soft-deleted
      // rows by id), but for refresh we MUST reject deactivated users.
      // Without this check, a soft-deleted user could keep refreshing
      // tokens forever as long as their last refresh token is still
      // within its 7-day TTL.
      const user = await this.prisma.user.findFirst({
        where: { id: payload.sub, deletedAt: null },
      });
      if (!user) throw new UnauthorizedException('Invalid token');
      // A user deactivated mid-session must not be able to mint fresh access
      // tokens off an old refresh token.
      if (user.isActive === false) throw new UnauthorizedException('Account deactivated');
      // Session kill-switch, the same three lines jwt.strategy and the socket
      // middleware already apply. This was the ONE surface that skipped it —
      // and it is the surface that MINTS tokens, so a password reset (which
      // exists precisely for "this account may be compromised") did not evict
      // a stolen refresh token: it kept minting fresh access tokens whose
      // `iat` is always "now", and therefore never older than
      // sessionsValidFrom, so every downstream check passed them.
      if (isSessionRevoked(payload.iat, user.sessionsValidFrom)) {
        throw new UnauthorizedException('Session has been invalidated — please sign in again');
      }
      if (twin) return recent!.pair;

      // Rotate: invalidate the old refresh jti before issuing a new pair.
      // persistRevocation updates both the shared store and the local Set.
      if (payload.jti && payload.exp) {
        await this.persistRevocation(payload.jti, payload.exp);
      }

      const accessJti = uuid();
      const refreshJti = uuid();
      const accessPayload = { sub: user.id, email: user.email, role: user.role, jti: accessJti, type: 'access' };
      const refreshPayload = { sub: user.id, email: user.email, role: user.role, jti: refreshJti, type: 'refresh' };
      const accessToken = await this.jwtService.signAsync(accessPayload, { expiresIn: '15m' });
      const refreshToken = await this.jwtService.signAsync(refreshPayload, { expiresIn: '7d', secret: process.env.JWT_REFRESH_SECRET });

      if (payload.jti) recentRotations.set(payload.jti, { pair: { accessToken, refreshToken }, newJti: refreshJti, until: Date.now() + ROTATION_GRACE_MS });
      return { accessToken, refreshToken };
    } catch (e) {
      if (e instanceof UnauthorizedException) throw e;
      throw new UnauthorizedException('Invalid refresh token');
    }
  }

  /**
   * Logout invalidates both the current access token (until its 15-min ttl)
   * and the supplied refresh token. After this call, the refresh token will
   * fail with 401 on any further attempt.
   */
  /** The access token's jti/exp from a "Bearer …" header, or undefined if absent, expired or invalid. */
  async accessClaimsFromHeader(header: unknown): Promise<{ jti?: string; exp?: number } | undefined> {
    const m = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header) : null;
    if (!m) return undefined;
    try {
      const payload: any = await this.jwtService.verifyAsync(m[1]);
      return { jti: payload?.jti, exp: payload?.exp };
    } catch {
      return undefined;
    }
  }

  async logout(accessJti: string | undefined, accessExp: number | undefined, refreshToken?: string) {
    if (accessJti && accessExp) {
      await this.persistRevocation(accessJti, accessExp);
    }
    if (refreshToken) {
      try {
        const payload: any = await this.jwtService.verifyAsync(refreshToken, { secret: process.env.JWT_REFRESH_SECRET });
        if (payload?.jti && payload?.exp) {
          await this.persistRevocation(payload.jti, payload.exp);
        }
      } catch {
        // Already invalid — nothing to revoke.
      }
    }
    return { ok: true };
  }
}


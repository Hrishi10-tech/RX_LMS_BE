import {
  Injectable,
  BadRequestException,
  UnauthorizedException,
  NotFoundException,
  ServiceUnavailableException,
  Logger,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import * as crypto from 'crypto';
import * as bcrypt from 'bcrypt';
import { BCRYPT_ROUNDS } from '../common/config/thresholds';
import { SmtpService, VaultCryptoService } from '../integrations';

const OTP_EXPIRY_MS = 10 * 60 * 1000; // 10 minutes

@Injectable()
export class PlatformCredentialsService {
  private readonly logger = new Logger(PlatformCredentialsService.name);
  private otpStore = new Map<string, { otp: string; expiresAt: number; attempts: number }>();

  constructor(
    private prisma: PrismaClient,
    private smtp: SmtpService,
    private crypto: VaultCryptoService,
  ) {}

  // ---- OTP / Reset flow ----

  async getResetEmail(): Promise<string | null> {
    const config = await this.prisma.vaultConfig.findFirst();
    return config?.resetEmail || null;
  }

  async setResetEmail(email: string): Promise<void> {
    const config = await this.prisma.vaultConfig.findFirst();
    if (config) {
      await this.prisma.vaultConfig.update({ where: { id: config.id }, data: { resetEmail: email } });
    } else {
      // Create placeholder config — masterKeyHash is empty string to indicate vault not yet set up
      await this.prisma.vaultConfig.create({ data: { masterKeyHash: '', resetEmail: email } });
    }
  }

  async sendResetOtp(email: string): Promise<void> {
    const config = await this.prisma.vaultConfig.findFirst();
    const allowedEmail = config?.resetEmail;
    if (!allowedEmail) {
      throw new BadRequestException('No reset email configured. Ask your Super Admin to set one.');
    }
    if (email.toLowerCase() !== allowedEmail.toLowerCase()) {
      throw new BadRequestException('This email is not authorized for vault reset');
    }

    const otp = crypto.randomInt(100000, 999999).toString();
    this.otpStore.set(email.toLowerCase(), {
      otp,
      expiresAt: Date.now() + OTP_EXPIRY_MS,
      attempts: 0,
    });

    // The OTP is already stored at this point, so an unguarded send failure was
    // the worst of both worlds: the caller got a raw 500 (reading as "nothing
    // happened") while a live code sat in memory that no one could ever
    // receive. With mail unconfigured — VAULT_RESET_EMAIL_PASSWORD blank, which
    // is the default — that was every single attempt. Drop the stored code so
    // the state matches reality, and return a message that says what to fix.
    try {
      await this.sendOtpMail(email, otp);
    } catch (e) {
      this.otpStore.delete(email.toLowerCase());
      this.logger.error(`Failed to email vault-reset OTP to ${email}: ${(e as any)?.message || e}`);
      throw new ServiceUnavailableException(
        'Could not send the OTP email, so the vault reset was cancelled. Check the outbound mail settings (VAULT_RESET_EMAIL / VAULT_RESET_EMAIL_PASSWORD) and try again.',
      );
    }

    this.logger.log(`OTP sent to ${email} for vault reset`);
  }

  /** The OTP email itself — split out so the caller above can wrap it. */
  private async sendOtpMail(email: string, otp: string): Promise<void> {
    await this.smtp.sendMail({
      to: email,
      subject: 'Vault Master Password Reset — OTP',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 400px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #2D2D2D; margin-bottom: 8px;">Vault Reset OTP</h2>
          <p style="color: #6B6B6B; font-size: 14px;">Use this code to reset your vault master password:</p>
          <div style="background: #F5F3FF; border: 2px solid #7C3AED; border-radius: 12px; padding: 20px; text-align: center; margin: 20px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #7C3AED;">${otp}</span>
          </div>
          <p style="color: #6B6B6B; font-size: 12px;">This reset securely verifies your identity. Your saved credentials will remain intact and safe.</p>
        </div>
      `,
    });
  }

  async resetWithOtp(email: string, otp: string, newPassword: string): Promise<void> {
    const stored = this.otpStore.get(email.toLowerCase());
    if (!stored) {
      throw new BadRequestException('No OTP requested for this email');
    }
    if (Date.now() > stored.expiresAt) {
      this.otpStore.delete(email.toLowerCase());
      throw new BadRequestException('OTP has expired. Please request a new one.');
    }
    if (stored.otp !== otp) {
      // Invalidate after 5 wrong guesses so a fixed 6-digit code isn't
      // grindable within its 10-min window (the throttle caps the rate;
      // this caps the total attempts per issued OTP). A single typo
      // doesn't burn the OTP, but a brute-force run does.
      stored.attempts += 1;
      if (stored.attempts >= 5) {
        this.otpStore.delete(email.toLowerCase());
        throw new BadRequestException('Too many incorrect attempts. Please request a new OTP.');
      }
      throw new BadRequestException('Invalid OTP');
    }

    // OTP verified — reset master password, credentials are now safely preserved!
    this.otpStore.delete(email.toLowerCase());

    const config = await this.prisma.vaultConfig.findFirst();
    await this.prisma.$transaction(async (tx) => {
      const hash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
      if (config) {
        await tx.vaultConfig.update({ where: { id: config.id }, data: { masterKeyHash: hash } });
      } else {
        await tx.vaultConfig.create({ data: { masterKeyHash: hash } });
      }
    });

    this.logger.log(`Vault master password reset via OTP for ${email}. Credentials preserved.`);
  }

  // ---- Vault setup / verification ----

  async isVaultSetup(): Promise<boolean> {
    const config = await this.prisma.vaultConfig.findFirst();
    // Vault is only "set up" if masterKeyHash is non-empty (not a placeholder from email config)
    return !!config && !!config.masterKeyHash;
  }

  async setupMasterPassword(masterPassword: string, seederId?: string): Promise<void> {
    const existing = await this.prisma.vaultConfig.findFirst();
    if (existing && existing.masterKeyHash) {
      throw new BadRequestException('Vault is already set up');
    }
    const hash = await bcrypt.hash(masterPassword, BCRYPT_ROUNDS);
    if (existing) {
      await this.prisma.vaultConfig.update({
        where: { id: existing.id },
        data: { masterKeyHash: hash },
      });
    } else {
      await this.prisma.vaultConfig.create({
        data: { masterKeyHash: hash },
      });
    }

    // Seed initial platform credentials if vault is empty
    const count = await this.prisma.platformCredential.count();
    if (count === 0 && seederId) {
      await this.seedInitialCredentials(seederId);
    }
  }

  private async seedInitialCredentials(userId: string): Promise<void> {
    const entries = [
      { platform: 'Gmail', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Amazon', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Amazon', loginId: 'innovator.rx@gmail.com' },
      { platform: 'WOL 3D', loginId: 'accounts@rhythmrx.ai' },
      { platform: 'Element 14', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Mouser', loginId: 'Rhythmrx' },
      { platform: 'Digikey', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Digikey', loginId: 'adhitya1327@gmail.com' },
      { platform: 'Robu', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'JLCPCB', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'INVENTORY Gmail & Zoho', loginId: 'Inventory@rhythmrx.ai' },
      { platform: 'LCSC Electronics', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Alibaba', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Matter Hackers', loginId: 'Procurement@rhythmrx.ai' },
      { platform: 'Electronicscomp.com', loginId: 'Procurement@rhythmrx.ai' },
      { platform: 'Microsoft Excel Procurement', loginId: 'Procurement@rhythmrx.ai' },
      { platform: 'REWAtech', loginId: 'acc.prasanna@techindiamail.com' },
      { platform: 'Omrook', loginId: 'acc.prasanna@techindiamail.com' },
      { platform: 'RS Delivers', loginId: 'acc.prasanna@techindiamail.com' },
      { platform: 'HP Smart', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'DotMed', loginId: 'acc.prasanna@techindiamail.com' },
      { platform: 'OnlyScrews', loginId: 'acc.prasanna@techindiamail.com' },
      { platform: 'PCBWay', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Made in China', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Payoneer', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'TE Connectivity', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'Taoglas', loginId: 'procurement@rhythmrx.ai' },
      { platform: 'RS Pro', loginId: 'procurement@rhythmrx.ai' },
    ];

    const records = entries.map((e) => {
      const { encrypted, iv, authTag } = this.crypto.encrypt('');
      return {
        platform: e.platform,
        loginId: e.loginId,
        encryptedPassword: encrypted,
        iv,
        authTag,
        notes: null,
        createdById: userId,
      };
    });

    await this.prisma.platformCredential.createMany({ data: records });
    this.logger.log(`Seeded ${records.length} initial platform credentials`);
  }

  async verifyMasterPassword(masterPassword: string): Promise<boolean> {
    const config = await this.prisma.vaultConfig.findFirst();
    if (!config) {
      throw new BadRequestException('Vault is not set up yet');
    }
    return bcrypt.compare(masterPassword, config.masterKeyHash);
  }

  async changeMasterPassword(oldPassword: string, newPassword: string): Promise<void> {
    const valid = await this.verifyMasterPassword(oldPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }

    // Vault key is server-side, no need to re-encrypt stored credentials when master auth changes.
    const newHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    const config = await this.prisma.vaultConfig.findFirst();
    await this.prisma.vaultConfig.update({
      where: { id: config.id },
      data: { masterKeyHash: newHash },
    });
  }

  // ---- CRUD operations ----

  /**
   * Decrypt one row's password, isolating the failure. A row whose ciphertext
   * no longer decrypts (the usual cause: VAULT_SECRET_KEY was rotated without
   * re-encrypting the existing rows) must NOT be able to take down the whole
   * vault — previously ONE such row made the unlock call throw a bare 500 and
   * the user saw nothing at all instead of the other N good credentials.
   *
   * Returns the plaintext on success, or null plus a marker the UI can render
   * on that single entry. The failure is logged, not swallowed silently.
   */
  private tryDecryptPassword(cred: { id: string; platform: string; encryptedPassword: string; iv: string; authTag: string }) {
    try {
      return { password: this.crypto.decrypt(cred.encryptedPassword, cred.iv, cred.authTag) as string | null };
    } catch (err) {
      this.logger.error(
        `Failed to decrypt vault credential ${cred.id} (${cred.platform}): ${err instanceof Error ? err.message : String(err)}. ` +
          `The stored ciphertext does not match the current VAULT_SECRET_KEY — this credential must be re-entered.`,
      );
      return {
        password: null as string | null,
        undecryptable: true,
        error: 'This credential could not be decrypted (the vault encryption key has changed). Re-enter the password to fix it.',
      };
    }
  }

  /**
   * Map a raw PlatformCredential row to the client-safe shape: decrypt the
   * password and DROP the secret triplet (encryptedPassword/iv/authTag) so
   * the wire ciphertext + nonce never leave the server. Single source of
   * truth for what findAll/create/update return.
   *
   * An undecryptable row comes back with `password: null` and
   * `undecryptable: true` rather than throwing — see tryDecryptPassword.
   */
  private toSafeCredential(cred: {
    id: string;
    platform: string;
    loginId: string;
    encryptedPassword: string;
    iv: string;
    authTag: string;
    notes: string | null;
    createdById: string;
    createdAt: Date;
    updatedAt: Date;
  }) {
    const decrypted = this.tryDecryptPassword(cred);
    return {
      id: cred.id,
      platform: cred.platform,
      loginId: cred.loginId,
      ...decrypted,
      notes: cred.notes,
      createdById: cred.createdById,
      createdAt: cred.createdAt,
      updatedAt: cred.updatedAt,
    };
  }

  async create(
    user: any,
    masterPassword: string,
    dto: { platform: string; loginId: string; password: string; notes?: string },
  ) {
    const valid = await this.verifyMasterPassword(masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }

    const { encrypted, iv, authTag } = this.crypto.encrypt(dto.password);

    const created = await this.prisma.platformCredential.create({
      data: {
        platform: dto.platform,
        loginId: dto.loginId,
        encryptedPassword: encrypted,
        iv,
        authTag,
        notes: dto.notes,
        createdById: user.id,
      },
    });
    return this.toSafeCredential(created);
  }

  async findAll(masterPassword: string) {
    const valid = await this.verifyMasterPassword(masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }

    const credentials = await this.prisma.platformCredential.findMany({
      orderBy: { createdAt: 'desc' },
    });

    // Per-row decrypt isolation lives in toSafeCredential: a single row that
    // can't be decrypted comes back flagged instead of throwing, so the rest
    // of the vault still lists.
    return credentials.map((cred) => this.toSafeCredential(cred));
  }

  /**
   * Match a list of vendor names against vault credentials. Used by the
   * Finance pay modal to surface vendor portal logins inline so the
   * payer doesn't have to switch to the Vault page mid-payment.
   *
   * Same trust contract as findAll: caller proves they know the master
   * password before any decryption happens. Match is case-insensitive
   * substring (either direction) — vendor "Robu.in" matches credential
   * "robu" or "robu.in" or "Robu" without case sensitivity.
   *
   * Returns one entry per input vendorName (preserves order + dedup),
   * with either the decrypted credential or `null` if no vault entry
   * matches. The "no match" entries are useful UX info — they tell
   * finance "you need to add this vendor to the vault".
   */
  async matchByVendorNames(masterPassword: string, vendorNames: string[]) {
    const valid = await this.verifyMasterPassword(masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }
    // Dedup + normalise input. Empty strings filtered out so a stray
    // "" or null vendor name doesn't try to match every credential.
    const uniqueNames = Array.from(new Set(
      (vendorNames || [])
        .map(n => (n ?? '').trim())
        .filter(n => n.length > 0),
    ));
    if (uniqueNames.length === 0) return [];

    const all = await this.prisma.platformCredential.findMany();
    return uniqueNames.map((vendorName) => {
      const vLower = vendorName.toLowerCase();
      // Case-insensitive bidirectional substring match. "Robu.in" matches
      // a credential with platform "Robu" (vendor longer than platform)
      // AND a credential with platform "Robu.in Components" (platform
      // longer than vendor). Picks the SHORTEST matching platform to
      // prefer specific matches over generic ones.
      const matches = all
        .filter((c) => {
          const pLower = (c.platform ?? '').toLowerCase();
          return pLower.length > 0 && (pLower.includes(vLower) || vLower.includes(pLower));
        })
        .sort((a, b) => a.platform.length - b.platform.length);
      const cred = matches[0];
      if (!cred) return { vendorName, matched: false, credential: null as any };
      // Same per-row isolation as the vault list: one undecryptable credential
      // must not 500 the whole pay-modal lookup for every other vendor.
      const decrypted = this.tryDecryptPassword(cred);
      return {
        vendorName,
        matched: true,
        credential: {
          id: cred.id,
          platform: cred.platform,
          loginId: cred.loginId,
          ...decrypted,
          notes: cred.notes,
        },
      };
    });
  }

  async update(
    id: string,
    masterPassword: string,
    dto: { platform?: string; loginId?: string; password?: string; notes?: string },
  ) {
    const valid = await this.verifyMasterPassword(masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }

    const existing = await this.prisma.platformCredential.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Credential not found');
    }

    const updateData: any = {};
    if (dto.platform !== undefined) updateData.platform = dto.platform;
    if (dto.loginId !== undefined) updateData.loginId = dto.loginId;
    if (dto.notes !== undefined) updateData.notes = dto.notes;

    if (dto.password !== undefined) {
      const { encrypted, iv, authTag } = this.crypto.encrypt(dto.password);
      updateData.encryptedPassword = encrypted;
      updateData.iv = iv;
      updateData.authTag = authTag;
    }

    const updated = await this.prisma.platformCredential.update({
      where: { id },
      data: updateData,
    });
    return this.toSafeCredential(updated);
  }

  async delete(id: string) {
    const existing = await this.prisma.platformCredential.findUnique({
      where: { id },
    });
    if (!existing) {
      throw new NotFoundException('Credential not found');
    }
    return this.prisma.platformCredential.delete({ where: { id } });
  }

  async importBulk(
    user: any,
    masterPassword: string,
    entries: { platform: string; loginId: string; password: string; notes?: string }[],
  ) {
    const valid = await this.verifyMasterPassword(masterPassword);
    if (!valid) {
      throw new UnauthorizedException('Invalid master password');
    }

    const records = entries.map((entry) => {
      const { encrypted, iv, authTag } = this.crypto.encrypt(entry.password);
      return {
        platform: entry.platform,
        loginId: entry.loginId,
        encryptedPassword: encrypted,
        iv,
        authTag,
        notes: entry.notes || null,
        createdById: user.id,
      };
    });

    return this.prisma.platformCredential.createMany({ data: records });
  }
}

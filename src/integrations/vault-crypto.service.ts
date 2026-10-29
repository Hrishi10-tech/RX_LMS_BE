import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';

/**
 * AES-256-GCM symmetric encryption for the platform-credentials vault.
 *
 * The key is sourced from `VAULT_SECRET_KEY` (env). We used to fall back to a
 * hardcoded string for dev convenience, but that meant anyone with source could
 * decrypt every stored credential — fail-fast on missing/short keys instead.
 */
@Injectable()
export class VaultCryptoService {
  private getVaultKey(): Buffer {
    const rawKey = process.env.VAULT_SECRET_KEY;
    if (!rawKey || rawKey.length < 32) {
      throw new Error(
        'VAULT_SECRET_KEY is missing or shorter than 32 characters. Set it in .env to a random 32+ char string.',
      );
    }
    return Buffer.from(rawKey.substring(0, 32), 'utf8');
  }

  encrypt(plaintext: string): { encrypted: string; iv: string; authTag: string } {
    const key = this.getVaultKey();
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

    let encrypted = cipher.update(plaintext, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');

    return {
      encrypted,
      iv: iv.toString('hex'),
      authTag,
    };
  }

  decrypt(encrypted: string, iv: string, authTag: string): string {
    const key = this.getVaultKey();

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'hex'));
    decipher.setAuthTag(Buffer.from(authTag, 'hex'));

    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  }
}

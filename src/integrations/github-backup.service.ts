import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * GitHub-backed off-site backup destination.
 *
 * Why GitHub: Google Drive service accounts can't upload to personal
 * Drives (zero storage quota — a hard Google policy). GitHub's Contents
 * API lets us write blobs into a private repo for free, without paying
 * for Workspace + Shared Drives. Each blob is AES-256-GCM encrypted
 * before upload so a leaked PAT + leaked repo still don't reveal data
 * without the VAULT_SECRET_KEY.
 *
 * This service is stateless wrt config: every method takes the
 * decrypted PAT + repo identifier at call time. Storage + decryption
 * happens in BackupConfigService.
 */
@Injectable()
export class GithubBackupService {
  private readonly logger = new Logger(GithubBackupService.name);
  private readonly apiBase = 'https://api.github.com';

  /**
   * Resolve the encryption key the same way VaultCryptoService does so
   * the encrypted blobs are decipherable by anyone who has the key (the
   * app itself, or the operator with a restored copy of .env).
   */
  private getKey(): Buffer {
    const raw = process.env.VAULT_SECRET_KEY;
    if (!raw || raw.length < 32) {
      throw new Error(
        'VAULT_SECRET_KEY is missing or shorter than 32 characters. Cannot encrypt backups.',
      );
    }
    return Buffer.from(raw.substring(0, 32), 'utf8');
  }

  /**
   * Encrypt the on-disk archive in-place to a sibling `.enc` file.
   * Format: [12-byte IV][16-byte authTag][ciphertext]. Self-contained
   * so the decrypt routine doesn't need any out-of-band metadata.
   */
  private encryptFile(srcPath: string): { encPath: string; size: number } {
    const key = this.getKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = fs.readFileSync(srcPath);
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const blob = Buffer.concat([iv, authTag, enc]);
    const encPath = srcPath + '.enc';
    fs.writeFileSync(encPath, blob);
    return { encPath, size: blob.length };
  }

  /**
   * GitHub API wrapper — adds the standard auth + Accept headers and
   * surfaces a clean error message on failure. Uses the global fetch
   * (Node 18+ has it built-in; this project's Dockerfile uses Node 20).
   */
  private async gh(token: string, path: string, init: RequestInit = {}): Promise<any> {
    const res = await fetch(`${this.apiBase}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      let parsed: any = {};
      try { parsed = JSON.parse(body); } catch { /* keep raw */ }
      const msg = parsed.message || body || res.statusText;
      const err: any = new Error(`GitHub API ${res.status}: ${msg}`);
      err.status = res.status;
      err.body = parsed;
      throw err;
    }
    // 204 No Content (DELETE) returns empty body.
    if (res.status === 204) return null;
    return res.json();
  }

  /**
   * Probe the repo + token. Catches the three common config mistakes
   * with clear messages: bad token, wrong repo, no write scope.
   */
  async testConnection(token: string, repo: string): Promise<{ ok: true; repo: string; defaultBranch: string }> {
    if (!repo || !repo.includes('/')) {
      throw new BadRequestException('Repo must be in "owner/name" form, e.g. "you/lab-management-data-backups".');
    }
    try {
      const data = await this.gh(token, `/repos/${repo}`);
      // The user-facing error wording mirrors what the operator can
      // actually fix from the GitHub UI.
      if (!data.permissions?.push) {
        throw new BadRequestException(
          `Token has read access on ${repo} but no write permission. Regenerate the PAT with the "Contents: Read and write" scope.`,
        );
      }
      return { ok: true, repo, defaultBranch: data.default_branch || 'main' };
    } catch (e: any) {
      if (e instanceof BadRequestException) throw e;
      if (e.status === 401) {
        throw new BadRequestException('GitHub token is invalid or expired. Generate a new fine-grained PAT.');
      }
      if (e.status === 404) {
        throw new BadRequestException(
          `Repo "${repo}" not found, or this token doesn't have access to it. Check the name + that the PAT covers this repo.`,
        );
      }
      throw new BadRequestException(`GitHub error: ${e.message}`);
    }
  }

  /**
   * Upload an encrypted backup. The local archive is encrypted to a
   * sibling .enc file first; then the .enc bytes are PUT to
   *   backups/<YYYY-MM>/<originalFilename>.enc
   * via the Contents API. Path-with-subfolders auto-creates the
   * intermediate directories on GitHub's side.
   *
   * Returns the SHA of the new blob so the caller can store it for
   * later deletion (retention) without needing to GET the file first.
   */
  async uploadEncryptedBackup(
    token: string,
    repo: string,
    branch: string | undefined,
    localArchivePath: string,
  ): Promise<{ path: string; sha: string; sizeBytes: number; htmlUrl?: string }> {
    if (!fs.existsSync(localArchivePath)) {
      throw new BadRequestException(`Backup file not found at ${localArchivePath}`);
    }

    // 1. Encrypt the on-disk archive.
    const { encPath, size } = this.encryptFile(localArchivePath);

    try {
      // 2. Build the remote path: backups/YYYY-MM/<filename>.enc
      const now = new Date();
      const yyyymm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
      const filename = path.basename(encPath);
      const remotePath = `backups/${yyyymm}/${filename}`;

      // 3. Encode + PUT. Single-shot upload is fine up to ~100MB (GitHub's
      // documented limit for the Contents API). Our archives are typically
      // a few MB; if we ever blow past 100MB we'll need the Git Data API.
      const contentB64 = fs.readFileSync(encPath).toString('base64');
      const body = {
        message: `Backup: ${filename}`,
        content: contentB64,
        ...(branch ? { branch } : {}),
      };

      const result = await this.gh(token, `/repos/${repo}/contents/${remotePath}`, {
        method: 'PUT',
        body: JSON.stringify(body),
      });

      this.logger.log(`Uploaded ${remotePath} (${size} bytes) to GitHub ${repo} as ${result.content.sha}`);
      return {
        path: result.content.path,
        sha: result.content.sha,
        sizeBytes: size,
        htmlUrl: result.content.html_url,
      };
    } finally {
      // Always clean up the local .enc file — we don't need it on disk
      // once it's uploaded; the unencrypted .tar.gz alongside is still
      // useful for local-restore drills.
      try { fs.unlinkSync(encPath); } catch { /* best-effort */ }
    }
  }

  /**
   * List backup blobs already in the repo. Used by the retention sweep
   * to know what's there before deciding what to delete. Returns sha
   * (needed for deletion) + path + size for each blob.
   *
   * Walks the `backups/` directory month-by-month so we don't blow up
   * on very large directory listings (GitHub paginates after ~1000).
   */
  async listBackups(token: string, repo: string): Promise<Array<{ path: string; sha: string; sizeBytes: number; uploadedAt: Date }>> {
    const results: Array<{ path: string; sha: string; sizeBytes: number; uploadedAt: Date }> = [];
    try {
      // Top-level: list the month subfolders.
      const months: any[] = await this.gh(token, `/repos/${repo}/contents/backups`).catch((e) => {
        // 404 = no backups yet, not an error.
        if (e.status === 404) return [];
        throw e;
      });
      if (!Array.isArray(months)) return results;
      for (const monthDir of months.filter((m: any) => m.type === 'dir')) {
        const files: any[] = await this.gh(token, `/repos/${repo}/contents/${monthDir.path}`).catch(() => []);
        for (const f of (Array.isArray(files) ? files : []).filter((x: any) => x.type === 'file')) {
          // The filename starts with "full_backup_YYYY-MM-DDTHH-MM-SS-mmmZ.tar.gz.enc".
          // Parse the timestamp out of it; fall back to now if the pattern doesn't match.
          const m = f.name.match(/full_backup_(.+)\.tar\.gz\.enc$/);
          let ts = new Date();
          if (m) {
            // m[1] is `YYYY-MM-DDTHH-MM-SS-mmmZ` — an ISO string with ':' and
            // '.' swapped for '-' to be filename-safe. Reverse ONLY the time
            // separators; the date's dashes must STAY dashes. The previous
            // `.replace(/-/g, ':')` also clobbered the date (`2026:06:10T...`),
            // which Date rejects → every blob fell back to `now`, so retention
            // saw them all as <24h old and never thinned (unbounded growth).
            const tIdx = m[1].indexOf('T');
            let iso = m[1];
            if (tIdx > 0) {
              const datePart = m[1].slice(0, tIdx);                    // 2026-06-10
              const timePart = m[1].slice(tIdx + 1).replace(/Z$/, ''); // 14-30-00-123
              const [hh, mm, ss, ms] = timePart.split('-');
              if (hh && mm && ss) {
                iso = `${datePart}T${hh}:${mm}:${ss}${ms ? '.' + ms : ''}Z`;
              }
            }
            const parsed = new Date(iso);
            if (!isNaN(parsed.getTime())) ts = parsed;
          }
          results.push({ path: f.path, sha: f.sha, sizeBytes: f.size, uploadedAt: ts });
        }
      }
    } catch (e: any) {
      this.logger.warn(`listBackups failed: ${e.message}`);
    }
    return results;
  }

  /**
   * Download an encrypted backup blob and return the raw encrypted
   * bytes (the [12B IV][16B tag][ciphertext] layout uploadEncryptedBackup
   * wrote). Decryption is done by the caller — BackupConfigService —
   * because the key derivation lives there, not here.
   *
   * GitHub Contents API inlines base64 content for files up to 1MB;
   * larger files require a follow-up call to the Git Data blobs API
   * by SHA. Our tarballs typically exceed 1MB, so the blobs path is
   * the common path.
   */
  async downloadEncryptedBackup(token: string, repo: string, filePath: string): Promise<Buffer> {
    const meta: any = await this.gh(token, `/repos/${repo}/contents/${filePath}`);
    if (meta && typeof meta.content === 'string' && meta.content.length > 0) {
      // <1MB path — content inlined in the metadata response. GitHub
      // formats base64 with line breaks per RFC 2045, which Buffer.from
      // handles fine after stripping newlines.
      return Buffer.from(meta.content.replace(/\n/g, ''), 'base64');
    }
    if (!meta?.sha) {
      throw new BadRequestException(`Could not resolve GitHub blob SHA for ${filePath}.`);
    }
    // Big-file path — fetch the blob by SHA. Hard cap is ~100MB,
    // way past realistic backup size.
    const blob: any = await this.gh(token, `/repos/${repo}/git/blobs/${meta.sha}`);
    if (typeof blob?.content !== 'string') {
      throw new BadRequestException(`GitHub blob ${meta.sha} returned no content.`);
    }
    return Buffer.from(blob.content.replace(/\n/g, ''), 'base64');
  }

  /** Delete a single backup blob. Used by the retention sweep. */
  async deleteBackup(token: string, repo: string, branch: string | undefined, filePath: string, sha: string): Promise<void> {
    const body = {
      message: `Retention: delete ${filePath}`,
      sha,
      ...(branch ? { branch } : {}),
    };
    await this.gh(token, `/repos/${repo}/contents/${filePath}`, {
      method: 'DELETE',
      body: JSON.stringify(body),
    });
    this.logger.log(`Deleted ${filePath} from ${repo}`);
  }
}

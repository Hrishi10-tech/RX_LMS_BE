import { promises as fs, createReadStream } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import * as jwt from 'jsonwebtoken';
import { Logger } from '@nestjs/common';
import { StorageProvider, LocalStorageSignedClaim } from '../storage.types';

/**
 * Filesystem-backed storage. Default for dev + single-node prod.
 *
 * Layout: every object lives at `<LOCAL_STORAGE_ROOT>/<key>`. Keys look like
 * `fixed-assets/<uuid>.jpg` so the on-disk tree mirrors logical prefixes
 * (easy to back up, easy to migrate to S3 — `aws s3 sync` and the keys
 * carry over unchanged).
 *
 * Read URLs are NOT raw filesystem paths. They go through
 * `/api/storage/serve/<key>?sig=<jwt>` so we can enforce auth + expiry just
 * like S3 presigned URLs. The JWT contains the key + expiry; the controller
 * verifies it before streaming the file. Without this, a leaked URL would
 * grant indefinite access to anyone on the network — same failure mode S3
 * presigning solves.
 *
 * Signing secret: re-uses `JWT_SECRET` (the same one used for auth tokens).
 * That secret already has a 32-char minimum guard at boot, so we don't need
 * a separate `URL_SIGNING_SECRET` env var on day one — though that's a
 * trivial change later if rotation policies diverge.
 */
export class LocalStorageProvider implements StorageProvider {
    readonly name = 'local' as const;
    private readonly logger = new Logger(LocalStorageProvider.name);
    private readonly root: string;
    private readonly signingSecret: string;

    constructor() {
        this.root = path.resolve(process.env.LOCAL_STORAGE_ROOT || './uploads');
        const secret = process.env.URL_SIGNING_SECRET || process.env.JWT_SECRET;
        if (!secret || secret.length < 32) {
            throw new Error(
                'LocalStorageProvider: JWT_SECRET (or URL_SIGNING_SECRET) must be set and >= 32 chars — required to sign read URLs.'
            );
        }
        this.signingSecret = secret;
        this.logger.log(`Local storage root: ${this.root}`);
    }

    generateKey(prefix: string, extension: string): string {
        // Sanitise prefix to a safe path segment. Extensions are normalised
        // to lower-case + leading dot stripped to keep keys consistent.
        const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeExt = extension.replace(/^\.+/, '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
        return `${safePrefix}/${randomUUID()}.${safeExt}`;
    }

    async putObject(key: string, buffer: Buffer, _contentType: string): Promise<{ key: string }> {
        const safeKey = this.assertSafeKey(key);
        const fullPath = path.join(this.root, safeKey);
        await fs.mkdir(path.dirname(fullPath), { recursive: true });
        await fs.writeFile(fullPath, buffer);
        return { key: safeKey };
    }

    async getReadUrl(key: string, expiresSec = 300): Promise<string> {
        const safeKey = this.assertSafeKey(key);
        const claim: LocalStorageSignedClaim = {
            k: safeKey,
            exp: Math.floor(Date.now() / 1000) + expiresSec,
        };
        const sig = jwt.sign(claim, this.signingSecret, { algorithm: 'HS256' });
        // Encoded once because the key contains a '/' that's meaningful for
        // the controller's wildcard route, but the signature query value
        // should always be URL-safe.
        return `/api/storage/serve/${encodeURI(safeKey)}?sig=${encodeURIComponent(sig)}`;
    }

    async deleteObject(key: string): Promise<void> {
        const safeKey = this.assertSafeKey(key);
        const fullPath = path.join(this.root, safeKey);
        try {
            await fs.unlink(fullPath);
        } catch (err: any) {
            // Missing file is fine — best-effort contract. Anything else is
            // worth logging but we don't throw upstream; deleteObject is
            // usually called from a transaction tail where bailing would
            // strand the DB in an inconsistent state.
            if (err?.code !== 'ENOENT') {
                this.logger.warn(`deleteObject(${key}): ${err?.message || err}`);
            }
        }
    }

    async readObject(key: string): Promise<{ stream: NodeJS.ReadableStream; size?: number } | null> {
        const fullPath = path.join(this.root, this.assertSafeKey(key));
        try {
            const stat = await fs.stat(fullPath);
            if (!stat.isFile()) return null;
            return { stream: createReadStream(fullPath), size: stat.size };
        } catch {
            return null;
        }
    }

    async exists(key: string): Promise<boolean> {
        try {
            return (await fs.stat(path.join(this.root, this.assertSafeKey(key)))).isFile();
        } catch {
            return false;
        }
    }

    /**
     * Verify a signed read URL and return the key to serve. Throws if the
     * signature is invalid or expired. Called from the storage controller.
     */
    verifyReadSignature(key: string, sig: string): string {
        try {
            const claim = jwt.verify(sig, this.signingSecret, { algorithms: ['HS256'] }) as LocalStorageSignedClaim;
            if (claim.k !== key) {
                throw new Error('Signature key mismatch');
            }
            return this.assertSafeKey(key);
        } catch (err: any) {
            throw new Error(`Invalid or expired storage signature: ${err?.message || err}`);
        }
    }

    /** Filesystem path for a storage key — used by the controller to stream. */
    absolutePathFor(key: string): string {
        return path.join(this.root, this.assertSafeKey(key));
    }

    /**
     * Reject path-traversal attempts. Storage keys must be plain forward-
     * slash-separated paths with safe segments — no `..`, no leading `/`,
     * no null bytes, no Windows drive letters. We do this defensively even
     * though every caller goes through `generateKey()`, because the controller
     * passes in user-supplied URL path segments.
     */
    private assertSafeKey(key: string): string {
        if (typeof key !== 'string' || key.length === 0) {
            throw new Error('Storage key must be a non-empty string');
        }
        if (key.includes('..') || key.includes('\0') || key.startsWith('/') || /^[a-zA-Z]:/.test(key)) {
            throw new Error(`Unsafe storage key: ${key}`);
        }
        // Resolve and confirm it stays under root — belt-and-braces.
        const resolved = path.resolve(this.root, key);
        if (!resolved.startsWith(this.root + path.sep) && resolved !== this.root) {
            throw new Error(`Storage key escapes root: ${key}`);
        }
        return key;
    }
}

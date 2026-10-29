import * as jwtNs from 'jsonwebtoken';
import type { LocalStorageSignedClaim } from './storage.types';

/**
 * Short-lived read links for stored files, served by the app itself
 * (`/api/storage/serve/<key>?sig=…`) whichever store holds the bytes.
 *
 * In S3 mode these used to be presigned bucket URLs. The site's
 * Content-Security-Policy only lets images and video load from the app's own
 * origin, so every asset photo and video would have been blocked in
 * production. Streaming through the API keeps one origin, keeps the bucket
 * fully private, and needs no CSP or bucket CORS changes.
 */

// CJS module: the build sees the functions on the namespace, the ESM test
// runner under `.default`.
const jwt: typeof jwtNs = (jwtNs as any).default ?? jwtNs;

const secret = (): string => {
  const s = process.env.URL_SIGNING_SECRET || process.env.JWT_SECRET;
  if (!s || s.length < 32) {
    throw new Error('JWT_SECRET (or URL_SIGNING_SECRET) must be set and >= 32 chars — required to sign file links.');
  }
  return s;
};

/** Refuse keys that could reach outside the store. */
export function assertSafeStorageKey(key: string): string {
  if (typeof key !== 'string' || key.length === 0) throw new Error('Storage key must be a non-empty string');
  if (key.includes('..') || key.includes('\0') || key.startsWith('/') || key.includes('\\') || /^[a-zA-Z]:/.test(key)) {
    throw new Error(`Unsafe storage key: ${key}`);
  }
  return key;
}

export function signReadUrl(key: string, expiresSec = 300): string {
  const safeKey = assertSafeStorageKey(key);
  const claim: LocalStorageSignedClaim = { k: safeKey, exp: Math.floor(Date.now() / 1000) + expiresSec };
  const sig = jwt.sign(claim, secret(), { algorithm: 'HS256' });
  return `/api/storage/serve/${encodeURI(safeKey)}?sig=${encodeURIComponent(sig)}`;
}

/** The key the signature grants, or throws when it is invalid, expired, or for another key. */
export function verifyReadSignature(key: string, sig: string): string {
  try {
    const claim = jwt.verify(sig, secret(), { algorithms: ['HS256'] }) as LocalStorageSignedClaim;
    if (claim.k !== key) throw new Error('Signature key mismatch');
    return assertSafeStorageKey(key);
  } catch (err: any) {
    throw new Error(`Invalid or expired storage signature: ${err?.message || err}`);
  }
}

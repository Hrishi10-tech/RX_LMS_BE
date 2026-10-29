import type { Request, Response } from 'express';
import type { StorageEngine } from 'multer';
import * as path from 'path';
import { NotFoundException } from '@nestjs/common';
import { StorageService } from './storage.service';
import { safeUploadFilename } from '../common/utils/upload-filename.util';

/**
 * Every uploaded file — receipts, request and indent photos, feedback
 * attachments, vendor forms — goes through here, so where files live is one
 * decision: STORAGE_PROVIDER. `s3` keeps them in the bucket and nothing depends
 * on the server's disk; `local` (development) keeps them under ./uploads.
 *
 * These routes used multer's diskStorage, which wrote straight to ./uploads
 * whatever the provider said. On a host whose disk is replaced at every
 * deploy, that is where the files were lost; the hourly backup only narrowed
 * the window.
 *
 * Stored paths keep the shape they always had — `uploads/<folder>/<name>` —
 * so rows written before this change and rows written after it read the same
 * way, and switching provider needs no data migration: the S3 key is the
 * stored path without its leading `uploads/` (see storedKey).
 */

let shared: StorageService | null = null;

/** The one StorageService, shared by Nest's injector and the multer engine below. */
export function sharedStorage(): StorageService {
  if (!shared) shared = new StorageService();
  return shared;
}

/** `uploads/payment-receipts/x.pdf`, `./uploads/…` or an absolute legacy path → `payment-receipts/x.pdf`. */
export function storedKey(storedPath: string): string {
  const p = String(storedPath || '').replace(/\\/g, '/');
  const i = p.lastIndexOf('uploads/');
  return (i >= 0 ? p.slice(i + 'uploads/'.length) : p).replace(/^\/+/, '');
}

type StoredFile = Express.Multer.File & { head?: Buffer };

/**
 * A multer storage engine that saves into StorageService under `folder`.
 * The file arrives in memory (each route keeps its own size limit), its first
 * bytes are kept on `file.head` for the routes' content checks, and
 * `file.path` is set to the stored path the services already save.
 */
export function storedFilesEngine(folder: string): StorageEngine {
  return {
    _handleFile(_req: Request, file: Express.Multer.File, cb: (error?: any, info?: Partial<StoredFile>) => void) {
      const chunks: Buffer[] = [];
      file.stream.on('data', (c: Buffer) => chunks.push(c));
      file.stream.on('error', (err) => cb(err));
      file.stream.on('end', async () => {
        try {
          const buffer = Buffer.concat(chunks);
          const key = `${folder}/${safeUploadFilename(file.originalname)}`;
          await sharedStorage().putObject(key, buffer, mimeForPath(key));
          cb(null, {
            path: `uploads/${key}`,
            filename: path.basename(key),
            destination: `uploads/${folder}`,
            size: buffer.length,
            head: buffer.subarray(0, 64),
          });
        } catch (err) {
          cb(err);
        }
      });
    },
    _removeFile(_req: Request, file: Express.Multer.File, cb: (error: Error | null) => void) {
      sharedStorage().deleteObject(storedKey(file.path)).then(() => cb(null), (err) => cb(err));
    },
  };
}

/** The first bytes of an upload, for the "is this really an image / PDF" checks. */
export function uploadedHead(file: Express.Multer.File, n: number): Buffer {
  return ((file as StoredFile).head ?? Buffer.alloc(0)).subarray(0, n);
}

/** Best-effort delete of a stored file; a missing file is already the desired end state. */
export async function deleteStoredFile(storedPath: string | null | undefined): Promise<void> {
  if (!storedPath) return;
  try {
    await sharedStorage().deleteObject(storedKey(storedPath));
  } catch {
    /* best effort */
  }
}

/**
 * The type a stored file is served as, decided by its extension alone — never
 * by what the uploading browser claimed. In S3 mode the claimed type was saved
 * on the object and served back, so a file whose first bytes passed the
 * content check but was sent as text/html (or image/svg+xml) opened as a page
 * on the app's own domain. Anything not on this list downloads as bytes.
 */
export function mimeForPath(storedPath: string): string {
  return MIME_BY_EXT[path.extname(storedPath).toLowerCase()] ?? 'application/octet-stream';
}

const MIME_BY_EXT: Record<string, string> = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic', '.heif': 'image/heif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xls': 'application/vnd.ms-excel',
};

/**
 * Stream a stored file to the client, from S3 or disk. A row whose file is
 * gone answers a clean 404 rather than a 500. `downloadName` makes it an
 * attachment with that name; otherwise it is shown inline.
 */
export async function sendStoredFile(res: Response, storedPath: string, downloadName?: string): Promise<void> {
  const obj = await sharedStorage().readObject(storedKey(storedPath));
  if (!obj) throw new NotFoundException('The file for this record is no longer stored.');
  res.setHeader('Content-Type', mimeForPath(storedPath));
  // Belt and braces: the browser must not second-guess the type above.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (obj.size != null) res.setHeader('Content-Length', String(obj.size));
  res.setHeader('Cache-Control', 'private, max-age=60');
  if (downloadName) {
    res.setHeader('Content-Disposition', `attachment; filename="${downloadName.replace(/["\r\n]/g, '_')}"`);
  }
  obj.stream.on('error', () => { if (!res.headersSent) res.status(500); res.end(); });
  obj.stream.pipe(res);
}

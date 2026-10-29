/**
 * Generate a safe on-disk filename for an uploaded file.
 *
 * Defends against:
 *   - Path traversal (`../`, leading `/`, backslashes on Windows)
 *   - Null-byte injection (`foo\0.jpg` → some filesystems truncate)
 *   - Whitespace collisions on shell tools
 *   - Reserved Windows names (CON, NUL, AUX...) — strips them just in case
 *     the storage backend is ever moved to a Windows-hosted FS
 *   - Pathologically long names (FS limits, log noise)
 *
 * Layout: `<timestamp>-<random>-<sanitized-original>.<ext>` so:
 *   - Two simultaneous uploads of the same name can't collide
 *   - The original name is still recognisable in the disk listing
 *   - The extension is preserved so existing MIME-by-extension logic works
 */
import * as path from 'path';

const RESERVED_WINDOWS = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export function safeUploadFilename(originalName: string): string {
  const original = (originalName || 'file').toString();
  // Strip any directory components — `path.basename` collapses `../`
  // chains on POSIX. Then strip null bytes + control chars.
  // eslint-disable-next-line no-control-regex -- stripping control chars from filenames is precisely this sanitiser's job
  const base = path.basename(original).replace(/\0/g, '').replace(/[\x00-\x1f\x7f]/g, '');
  // Split extension to preserve it (case-folded) while we sanitise the stem.
  const ext = path.extname(base).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 16);
  let stem = path.basename(base, path.extname(base));
  // Replace anything that's not alphanumeric / dot / hyphen / underscore
  // with a single underscore. Collapse runs. Trim leading dots so the
  // file can't masquerade as hidden.
  stem = stem
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\.+/, '');
  if (RESERVED_WINDOWS.has(stem.toUpperCase())) stem = 'file_' + stem;
  // Cap stem so the full filename stays under ~150 chars (well clear of
  // any sane FS limit, leaves headroom for the prefix below).
  if (stem.length === 0) stem = 'file';
  if (stem.length > 80) stem = stem.slice(0, 80);

  const prefix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
  return `${prefix}-${stem}${ext}`;
}

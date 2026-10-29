import * as fs from 'fs';
import * as path from 'path';

/**
 * Copy a directory tree, refusing to follow or recreate symlinks.
 *
 * This replaces `cp -Rp <src>/. <dest>` on the restore path, which is a file
 * write primitive when the source is an archive somebody handed you.
 *
 * The attack, reproduced in the runtime container before this was written:
 *
 *   1. Archive one contains `uploads/report.pdf` as a SYMLINK to, say,
 *      `/app/dist/main.js`. `cp -R` copies a symlink as a symlink, so the
 *      link lands verbatim in the live uploads directory. Nothing looks
 *      wrong — it is a file called report.pdf.
 *   2. Archive two contains `uploads/report.pdf` as an ordinary file. `cp`
 *      opens the existing path for writing, FOLLOWS the link, and writes the
 *      attacker's bytes into /app/dist/main.js. Exit code 0, no warning.
 *
 * The Dockerfile chowns /app to the user the process runs as, so step 2 can
 * overwrite the application's own compiled code and get execution at the next
 * restart. Restores are a SUPER_ADMIN action, but the realistic attacker is
 * not the admin — it is whoever handed them the archive, which is exactly how
 * this feature is meant to be used ("restore the backup I sent you").
 *
 * So: symlinks are never recreated, never followed, and a destination that is
 * already a symlink is removed before writing rather than written through.
 * Every destination is additionally confined under `destRoot`, so a path that
 * escapes — by any route — is skipped instead of copied.
 */

export interface CopyTreeResult {
  /** Regular files written. */
  copied: number;
  /** Entries refused, with the reason, for reporting to the operator. */
  skipped: Array<{ entry: string; reason: 'symlink' | 'escapes-root' | 'not-a-regular-file' }>;
}

/** Is `candidate` inside `root` (or root itself)? Lexical, on resolved paths. */
function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function copyTreeNoSymlinks(srcRoot: string, destRoot: string): CopyTreeResult {
  const result: CopyTreeResult = { copied: 0, skipped: [] };
  const resolvedDestRoot = path.resolve(destRoot);
  fs.mkdirSync(resolvedDestRoot, { recursive: true });

  const walk = (srcDir: string, destDir: string, relBase: string) => {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const rel = relBase ? path.join(relBase, entry.name) : entry.name;
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.resolve(destDir, entry.name);

      // Confinement first — before any stat or write.
      if (!isInside(resolvedDestRoot, destPath)) {
        result.skipped.push({ entry: rel, reason: 'escapes-root' });
        continue;
      }

      // lstat, NOT stat: stat follows the link and would report the target's
      // type, which is precisely the question being dodged.
      const st = fs.lstatSync(srcPath);

      if (st.isSymbolicLink()) {
        result.skipped.push({ entry: rel, reason: 'symlink' });
        continue;
      }

      if (st.isDirectory()) {
        // If the destination is an existing symlink-to-directory, descending
        // into it would write through it. Remove the link and make a real
        // directory.
        removeIfSymlink(destPath);
        fs.mkdirSync(destPath, { recursive: true });
        walk(srcPath, destPath, rel);
        continue;
      }

      if (!st.isFile()) {
        // Sockets, fifos, devices — nothing an uploads folder should contain.
        result.skipped.push({ entry: rel, reason: 'not-a-regular-file' });
        continue;
      }

      // The write-through guard: if something already sits here as a symlink,
      // delete it so copyFileSync creates a fresh regular file instead of
      // following it.
      removeIfSymlink(destPath);
      fs.copyFileSync(srcPath, destPath);
      result.copied++;
    }
  };

  if (fs.existsSync(srcRoot)) walk(srcRoot, resolvedDestRoot, '');
  return result;
}

function removeIfSymlink(p: string): void {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p);
  } catch {
    /* does not exist — nothing to remove */
  }
}

/**
 * Entries in a tarball that must never be extracted.
 *
 * `tar -tvzf` prints a type character first: `l` symbolic link, `h` hard
 * link. Absolute paths and `..` segments are rejected too — GNU tar strips
 * them with a warning, but relying on a warning for a security property is
 * how this kind of bug survives.
 */
export function unsafeTarEntries(listing: string): string[] {
  const bad: string[] = [];
  for (const line of listing.split('\n')) {
    if (!line.trim()) continue;
    const type = line[0];
    // `tar -tvzf` format: "lrwxrwxrwx user/group 0 date name -> target"
    const name = (line.split(/\s+/).slice(5).join(' ') || '').split(' -> ')[0];
    if (type === 'l' || type === 'h') { bad.push(`${name} (link)`); continue; }
    if (name.startsWith('/') || name.split('/').includes('..')) bad.push(`${name} (path escape)`);
  }
  return bad;
}

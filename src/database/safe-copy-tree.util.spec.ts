import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { copyTreeNoSymlinks, unsafeTarEntries } from './safe-copy-tree.util';

/**
 * The attack these guard against was reproduced in the runtime container
 * before the fix: a first restore plants a symlink under uploads/, a second
 * restore writes a regular file at the same path, and `cp` follows the link
 * and overwrites whatever it pointed at — the application's own compiled code,
 * if the attacker aimed there.
 */
describe('copyTreeNoSymlinks', () => {
  let tmp: string;
  let src: string;
  let dest: string;
  let outside: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'copytree-'));
    src = path.join(tmp, 'src');
    dest = path.join(tmp, 'dest');
    outside = path.join(tmp, 'protected.txt');
    fs.mkdirSync(src, { recursive: true });
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(outside, 'ORIGINAL');
  });

  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('copies ordinary files and directories', () => {
    fs.mkdirSync(path.join(src, 'receipts'));
    fs.writeFileSync(path.join(src, 'a.pdf'), 'A');
    fs.writeFileSync(path.join(src, 'receipts', 'b.pdf'), 'B');

    const res = copyTreeNoSymlinks(src, dest);

    expect(res.copied).toBe(2);
    expect(res.skipped).toEqual([]);
    expect(fs.readFileSync(path.join(dest, 'a.pdf'), 'utf8')).toBe('A');
    expect(fs.readFileSync(path.join(dest, 'receipts', 'b.pdf'), 'utf8')).toBe('B');
  });

  // Step 1 of the attack: the link must never be recreated.
  it('refuses to recreate a symlink, and says so', () => {
    fs.symlinkSync(outside, path.join(src, 'report.pdf'));

    const res = copyTreeNoSymlinks(src, dest);

    expect(res.copied).toBe(0);
    expect(res.skipped).toEqual([{ entry: 'report.pdf', reason: 'symlink' }]);
    expect(fs.existsSync(path.join(dest, 'report.pdf'))).toBe(false);
  });

  // Step 2: even if a link is somehow already in place, writing must replace
  // it rather than write through it. This is the exact overwrite that was
  // reproduced against the container.
  it('replaces an existing symlink instead of writing through it', () => {
    fs.symlinkSync(outside, path.join(dest, 'report.pdf'));
    fs.writeFileSync(path.join(src, 'report.pdf'), 'ATTACKER');

    const res = copyTreeNoSymlinks(src, dest);

    expect(res.copied).toBe(1);
    expect(fs.readFileSync(outside, 'utf8')).toBe('ORIGINAL');          // untouched
    expect(fs.readFileSync(path.join(dest, 'report.pdf'), 'utf8')).toBe('ATTACKER');
    expect(fs.lstatSync(path.join(dest, 'report.pdf')).isSymbolicLink()).toBe(false);
  });

  it('replaces a symlinked DIRECTORY rather than descending through it', () => {
    const outsideDir = path.join(tmp, 'protected-dir');
    fs.mkdirSync(outsideDir);
    fs.symlinkSync(outsideDir, path.join(dest, 'receipts'));
    fs.mkdirSync(path.join(src, 'receipts'));
    fs.writeFileSync(path.join(src, 'receipts', 'c.pdf'), 'C');

    copyTreeNoSymlinks(src, dest);

    expect(fs.readdirSync(outsideDir)).toEqual([]);                     // nothing leaked out
    expect(fs.readFileSync(path.join(dest, 'receipts', 'c.pdf'), 'utf8')).toBe('C');
  });

  it('skips sockets, fifos and anything else that is not a regular file', () => {
    // A fifo is the portable one to create from Node without extra privileges.
    const fifo = path.join(src, 'weird');
    try {
      execFileSync('mkfifo', [fifo]);
    } catch {
      return; // mkfifo unavailable — nothing to assert on this platform
    }
    const res = copyTreeNoSymlinks(src, dest);
    expect(res.skipped).toEqual([{ entry: 'weird', reason: 'not-a-regular-file' }]);
  });

  it('is a no-op when the source does not exist', () => {
    expect(copyTreeNoSymlinks(path.join(tmp, 'nope'), dest)).toEqual({ copied: 0, skipped: [] });
  });
});

describe('unsafeTarEntries', () => {
  const listing = (...lines: string[]) => lines.join('\n');

  it('passes a clean archive', () => {
    expect(unsafeTarEntries(listing(
      '-rw-r--r-- nestjs/nodejs 1024 2026-10-13 10:00 db_backup_x.json',
      'drwxr-xr-x nestjs/nodejs    0 2026-10-13 10:00 uploads/',
      '-rw-r--r-- nestjs/nodejs  512 2026-10-13 10:00 uploads/receipts/a.pdf',
    ))).toEqual([]);
  });

  it('rejects a symbolic link', () => {
    const bad = unsafeTarEntries(
      'lrwxrwxrwx nestjs/nodejs 0 2026-10-13 10:00 uploads/report.pdf -> /app/dist/main.js',
    );
    expect(bad).toHaveLength(1);
    expect(bad[0]).toContain('uploads/report.pdf');
    expect(bad[0]).toContain('link');
  });

  it('rejects a hard link', () => {
    expect(unsafeTarEntries(
      'hrwxrwxrwx nestjs/nodejs 0 2026-10-13 10:00 uploads/x link to /etc/passwd',
    )).toHaveLength(1);
  });

  it('rejects absolute paths and parent-directory escapes', () => {
    expect(unsafeTarEntries(listing(
      '-rw-r--r-- nestjs/nodejs 1 2026-10-13 10:00 /etc/cron.d/evil',
      '-rw-r--r-- nestjs/nodejs 1 2026-10-13 10:00 uploads/../../dist/main.js',
    ))).toHaveLength(2);
  });

  it('ignores blank lines', () => {
    expect(unsafeTarEntries('\n\n')).toEqual([]);
  });
});

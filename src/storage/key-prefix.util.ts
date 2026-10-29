/**
 * The folder inside the bucket that uploaded files live under (`S3_PREFIX`).
 *
 * Production shares its bucket with the sandbox's backups (`uploads/…`), so
 * its files get a folder of their own — `prod-files/payment-receipts/x.pdf`
 * rather than `payment-receipts/x.pdf` at the top, next to someone else's
 * backups. The prefix is applied only at the bucket edge: the paths stored in
 * the database stay `uploads/payment-receipts/x.pdf`, so changing the folder
 * later is a bucket copy, not a data migration.
 *
 * "prod-files", "/prod-files/", "prod-files//" all mean the same folder.
 * Blank means the top of the bucket.
 */
export function normaliseKeyPrefix(raw: string | undefined | null): string {
  const p = String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .join('/');
  return p ? `${p}/` : '';
}

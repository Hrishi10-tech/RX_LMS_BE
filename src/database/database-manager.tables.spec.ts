import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Every model is either backed up or deliberately excluded. Nothing in
 * between.
 *
 * The header of database-manager.service.ts has claimed for a long time that
 * drift here is "a compile-time concern". It was not — nothing checked it, and
 * fourteen models had quietly fallen out of the list: app settings, notes,
 * payment receipts, customs duty payments, vendor orders, asset intakes, BOM
 * version history, depreciation config, FX rates and the snapshot audit trail.
 *
 * Leaving a model out is not "preserved untouched". The restore runs
 * `TRUNCATE ... CASCADE` over the tables it DOES know about, so any table with
 * a foreign key into one of them is emptied regardless — and then there is no
 * data in the snapshot to put back. Taking a backup and immediately restoring
 * it, which should be a no-op, was destroying all of the above and reporting
 * success.
 *
 * So this test exists to fail the moment somebody adds a model and forgets,
 * which is the only way that fourteen could ever have accumulated.
 *
 * Reads both files as text rather than importing them: the service pulls in
 * `@nestjs/common`, which is ESM-only and cannot be `require`d by Jest, and a
 * test that cannot run is worth less than no test at all.
 */

const root = join(process.cwd(), '..');
const schema = readFileSync(join(root, 'backend/prisma/schema.prisma'), 'utf8');
const service = readFileSync(
  join(root, 'backend/src/database/database-manager.service.ts'),
  'utf8',
);

/**
 * Models that must NOT be backed up, each for a stated reason. Keeping the
 * list here as well as in the service's header comment is the point: changing
 * one without the other fails below.
 */
const DELIBERATELY_EXCLUDED = new Set([
  'BackupConfig',       // singleton pointer for THIS environment
  'PasswordResetToken', // short-lived secrets; restoring revives dead links
  'RevokedToken',       // denylist of long-expired JWTs
  'PushSubscription',   // endpoints bound to one deployment's VAPID keys
  'FcmToken',           // app-install tokens bound to one deployment's Firebase project
]);

const schemaModels = (): string[] =>
  [...schema.matchAll(/^model\s+(\w+)\s*\{/gm)].map((m) => m[1]);

const backupBlock = (): string => {
  const start = service.indexOf('const BACKUP_TABLES');
  if (start === -1) throw new Error('BACKUP_TABLES has been renamed or removed');
  return service.slice(start, service.indexOf('];', start));
};

const backedUpTables = (): string[] =>
  [...backupBlock().matchAll(/table:\s*'(\w+)'/g)].map((m) => m[1]);

describe('backup table coverage', () => {
  it('backs up every model that is not deliberately excluded', () => {
    const listed = new Set(backedUpTables());
    const missing = schemaModels()
      .filter((m) => !listed.has(m) && !DELIBERATELY_EXCLUDED.has(m))
      .sort();

    // A restore TRUNCATEs ... CASCADE, so an unlisted table with a foreign key
    // into a backed-up one is EMPTIED and then not restored. Fix by adding it
    // to BACKUP_TABLES with the right tier, or — if it genuinely must not
    // travel — to DELIBERATELY_EXCLUDED here AND the header comment, with the
    // reason.
    expect({ modelsInSchemaButNotBackedUp: missing }).toEqual({ modelsInSchemaButNotBackedUp: [] });
  });

  it('does not list a table that no longer exists in the schema', () => {
    const models = new Set(schemaModels());
    const stale = backedUpTables().filter((t) => !models.has(t)).sort();
    expect({ listedButNoSuchModel: stale }).toEqual({ listedButNoSuchModel: [] });
  });

  it('never both excludes and backs up the same model', () => {
    const both = backedUpTables().filter((t) => DELIBERATELY_EXCLUDED.has(t));
    expect({ listedAndExcluded: both }).toEqual({ listedAndExcluded: [] });
  });

  it('keeps the exclusion list honest — each one is still a real model', () => {
    const models = new Set(schemaModels());
    const ghosts = [...DELIBERATELY_EXCLUDED].filter((m) => !models.has(m)).sort();
    expect({ excludedButNoSuchModel: ghosts }).toEqual({ excludedButNoSuchModel: [] });
  });

  it('states a reason in the header for every exclusion', () => {
    const header = service.slice(0, service.indexOf('const BACKUP_TABLES'));
    const unexplained = [...DELIBERATELY_EXCLUDED].filter((m) => !header.includes(m)).sort();
    expect({ excludedWithoutAStatedReason: unexplained }).toEqual({ excludedWithoutAStatedReason: [] });
  });

  // Tiers drive restore ORDER: roots first, leaves last. A tier that is not a
  // small non-negative integer means someone has guessed.
  it('gives every entry a sane tier', () => {
    const tiers = [...backupBlock().matchAll(/tier:\s*(\d+)/g)].map((m) => Number(m[1]));
    expect(tiers).toHaveLength(backedUpTables().length);
    for (const t of tiers) expect(t).toBeGreaterThanOrEqual(0);
    expect(Math.max(...tiers)).toBeLessThan(12);
  });
});

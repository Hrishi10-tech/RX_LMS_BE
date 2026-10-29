/**
 * Generates a serial number (e.g., IND-001) for the given Prisma model.
 *
 * Two concurrent indent/request creates used to race here: both would read
 * "last = IND-005", both would decide "next = IND-006", and one INSERT would
 * fail with a unique-constraint violation halfway through the transaction
 * (after items and approvals were already written). To prevent that we take a
 * Postgres transaction-scoped advisory lock keyed to the model. Within a
 * given transaction this serialises only the serial-generation step; the lock
 * is released automatically on COMMIT / ROLLBACK.
 *
 * Also: we now order by the serial field itself (descending) — the previous
 * ordering by `createdAt desc` could pick up an older record if clocks skewed
 * or two rows were inserted in the same millisecond.
 */
import { SOFT_DELETE_MODELS_CAMEL } from '../../prisma/soft-delete-models';

const LOCK_KEYS: Record<string, number> = {
  indent: 1001,
  componentRequest: 1002,
  purchaseOrder: 1003,
  fixedAsset: 1004,
  bomList: 1005,
};

// Physical table + column for each model, used by the numeric MAX lookup below.
// Hardcoded (never derived from input) because table/column names cannot be
// bound as SQL parameters — they are interpolated, so they must be constants.
const SERIAL_SOURCE: Record<string, { table: string; column: string }> = {
  indent: { table: 'Indent', column: 'serialNo' },
  componentRequest: { table: 'ComponentRequest', column: 'serialNo' },
  bomList: { table: 'BomList', column: 'serialNo' },
  fixedAsset: { table: 'FixedAsset', column: 'assetTag' },
  purchaseOrder: { table: 'PurchaseOrder', column: 'poNumber' },
};


export async function generateSerial(tx: any, model: string, prefix: string): Promise<string> {
  const serialField = model === 'purchaseOrder' ? 'poNumber' : model === 'fixedAsset' ? 'assetTag' : 'serialNo';
  const lockKey = LOCK_KEYS[model] ?? 9999;

  // Hard-check lockKey is an integer before letting it anywhere near
  // raw SQL. Today LOCK_KEYS only holds numeric literals, but a future
  // refactor that lets the key be model-derived would otherwise be one
  // typo away from SQL injection. Belt-and-braces.
  if (!Number.isInteger(lockKey) || lockKey < 0 || lockKey > 2_147_483_647) {
    throw new Error(`Invalid advisory lock key for model "${model}"`);
  }

  // Advisory lock — concurrent calls for the same model queue up here.
  // Using $queryRaw (parameterized) instead of $executeRawUnsafe so even
  // if lockKey somehow becomes user-controlled in the future, it goes
  // through Postgres's bind-parameter path and can't escape into SQL.
  try {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${lockKey}::bigint)`;
  } catch {
    // Non-postgres backends (e.g. tests with SQLite) silently skip the lock.
  }

  // Highest serial so far, compared NUMERICALLY.
  //
  // This used to be `orderBy: { serialNo: 'desc' }` — a TEXT sort, which ranks
  // 'IND-999' above 'IND-1000' (it compares '9' vs '1' character by character).
  // The moment a counter passed 999 the lookup got stuck on the 3-digit max, so
  // every subsequent create recomputed the same next value and died on the
  // unique index. Extracting the trailing digits and taking MAX() fixes the
  // ordering for good, at any magnitude.
  //
  // Deliberately counts soft-deleted rows too (matching the previous
  // `deletedAt: undefined` bypass) so a retired serial is never handed out
  // twice — historical documents keep their identity.
  let nextNumber = 1;
  const source = SERIAL_SOURCE[model];
  let resolved = false;

  if (source) {
    try {
      const rows: Array<{ max: number | bigint | null }> = await tx.$queryRawUnsafe(
        `SELECT MAX(CAST(SUBSTRING("${source.column}" FROM '([0-9]+)$') AS INTEGER)) AS max FROM "${source.table}"`,
      );
      const max = rows?.[0]?.max;
      nextNumber = max == null ? 1 : Number(max) + 1;
      resolved = true;
    } catch {
      // Non-Postgres backend (e.g. SQLite in tests) or a missing table — fall
      // through to the portable path below rather than failing the create.
    }
  }

  if (!resolved) {
    // Portable fallback (non-Postgres test backends only). Same behaviour as
    // before this fix, including its text-ordering limitation — acceptable
    // because it only runs against small, ephemeral test datasets.
    const findArgs: any = {
      orderBy: { [serialField]: 'desc' },
      select: { [serialField]: true },
    };
    if (SOFT_DELETE_MODELS_CAMEL.has(model)) {
      findArgs.where = { deletedAt: undefined };
    }
    const lastRecord = await tx[model].findFirst(findArgs);
    const lastSerial = lastRecord?.[serialField];
    if (lastSerial) {
      const parts = String(lastSerial).split('-');
      if (parts.length >= 2 && !isNaN(Number(parts[parts.length - 1]))) {
        nextNumber = parseInt(parts[parts.length - 1], 10) + 1;
      }
    }
  }

  // padStart(3) keeps existing serials looking identical (IND-001 … IND-999);
  // numbers past 999 simply render wider (IND-1000), which the numeric MAX
  // above now reads back correctly.
  return `${prefix}-${nextNumber.toString().padStart(3, '0')}`;
}

/**
 * Lock one row for the rest of the transaction (SELECT … FOR UPDATE).
 *
 * For the "read it, check its status, then write" paths. Under Postgres'
 * default READ COMMITTED a transaction does NOT stop another from changing the
 * row between the read and the write: a request issued at that moment was then
 * withdrawn (soft-deleted with the stock already out), or a returned one was
 * flipped back to In use by an extension approved a moment later. Taking the
 * lock first makes the other side wait, and its own status check then sees
 * this change.
 */
export type LockableTable = 'ComponentRequest' | 'Indent';

export async function lockRow(
  tx: { $queryRawUnsafe: (q: string, ...v: unknown[]) => Promise<unknown> },
  table: LockableTable,
  id: string,
): Promise<void> {
  await tx.$queryRawUnsafe(`SELECT id FROM "${table}" WHERE id = $1 FOR UPDATE`, id);
}

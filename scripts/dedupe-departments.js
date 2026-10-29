/**
 * One-shot cleanup: collapse duplicate Department rows (same name).
 *
 * Strategy:
 *   Per name group, keep the row with the most FK references (users +
 *   inventory + indents + componentRequests + fixedAssets + bomLists).
 *   Ties broken by oldest createdAt. Delete the others.
 *
 * Safe because the "loser" rows in our dataset all have zero references.
 * If a future run finds losers with >0 refs, the script aborts before
 * touching anything (operator must manually re-point first).
 *
 * Also tidies up AssetLocation rows whose departmentId is no longer
 * valid — the schema has onDelete:SetNull on that FK so they survive
 * the delete, but a stale standalone duplicate is just noise.
 */
const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

(async () => {
  const all = await p.department.findMany({
    include: {
      _count: { select: { users: true, inventory: true, indents: true, componentRequests: true, fixedAssets: true, bomLists: true, adminDepartments: true, assetLocations: true } },
    },
    orderBy: { createdAt: 'asc' },
  });

  // Group by name
  const groups = {};
  for (const d of all) {
    (groups[d.name] = groups[d.name] || []).push(d);
  }

  const dupeGroups = Object.entries(groups).filter(([_, rows]) => rows.length > 1);
  if (dupeGroups.length === 0) {
    console.log('No duplicate department names. Nothing to do.');
    process.exit(0);
  }

  console.log(`Found ${dupeGroups.length} duplicated names.\n`);
  const toDelete = [];
  let abortReason = null;

  for (const [name, rows] of dupeGroups) {
    // Score each by total FK count
    const scored = rows.map(r => ({
      row: r,
      score: r._count.users + r._count.inventory + r._count.indents + r._count.componentRequests + r._count.fixedAssets + r._count.bomLists + r._count.adminDepartments,
    }));
    scored.sort((a, b) => b.score - a.score || new Date(a.row.createdAt) - new Date(b.row.createdAt));
    const keeper = scored[0].row;
    const losers = scored.slice(1).map(s => s.row);

    console.log(`"${name}" → keeping ${keeper.id.slice(0,8)} (score ${scored[0].score})`);
    for (const l of losers) {
      const s = scored.find(x => x.row.id === l.id).score;
      console.log(`           deleting ${l.id.slice(0,8)} (score ${s})${s > 0 ? '  ⚠ HAS REFS' : ''}`);
      if (s > 0) {
        abortReason = `Department "${name}" duplicate ${l.id} has ${s} references — manual cleanup required first.`;
      }
      toDelete.push(l.id);
    }
  }

  if (abortReason) {
    console.error('\n✗ Aborting: ' + abortReason);
    console.error('Manually repoint the references to the keeper row, then re-run.');
    process.exit(1);
  }

  console.log(`\nDeleting ${toDelete.length} orphan rows…`);
  const result = await p.department.deleteMany({ where: { id: { in: toDelete } } });
  console.log(`✓ Deleted ${result.count} department rows.`);

  // Clean up any orphan AssetLocation rows that lost their department
  // FK as part of the cascade. The FK is SetNull so they survive but
  // their `departmentId` is now null AND their `name` is identical to
  // a kept lab-location → they're duplicates of the canonical row.
  const dangling = await p.assetLocation.findMany({
    where: { departmentId: null },
  });
  // For each dangling, check if a sibling row with the same name still has a departmentId.
  const stale = [];
  for (const d of dangling) {
    const sibling = await p.assetLocation.findFirst({
      where: { name: d.name, NOT: { id: d.id }, departmentId: { not: null } },
    });
    if (sibling) stale.push(d.id);
  }
  if (stale.length > 0) {
    const r = await p.assetLocation.deleteMany({ where: { id: { in: stale } } });
    console.log(`✓ Pruned ${r.count} stale AssetLocation rows.`);
  }

  await p.$disconnect();
  console.log('\nDone.');
})().catch(async (e) => {
  console.error(e);
  await p.$disconnect();
  process.exit(1);
});

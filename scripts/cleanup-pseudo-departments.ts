/**
 * One-time data cleanup: remove the legacy "Inventory", "Procurement",
 * "Finance" *pseudo-departments* from any environment that was seeded before
 * those roles were redefined as cross-departmental.
 *
 * Background
 * ----------
 * Earlier the system modelled INVENTORY / PROCUREMENT / FINANCE as both a
 * user *role* AND a *department*, which was a category error: those roles
 * operate org-wide, they don't belong to a single department. The seed was
 * updated to drop the department rows and stop linking users/items to them,
 * but databases seeded before that change still carry the rows + FKs.
 *
 * What it does
 * ------------
 *   1. For any user whose ROLE is INVENTORY / PROCUREMENT / FINANCE and whose
 *      departmentId still points at one of the pseudo-departments, NULL out
 *      their departmentId. Those roles intentionally have no dept affiliation.
 *   2. For any inventory item still linked to the pseudo "Inventory" dept,
 *      NULL out its departmentId. These are shared supplies (A4 paper, safety
 *      goggles, etc.) — they belong to no dept.
 *   3. Delete the pseudo-department rows themselves IF AND ONLY IF nothing
 *      else still references them. If something does (an orphan indent /
 *      request / item / non-matching user), bail loudly — better to leave
 *      the data alone than silently nullify a real link.
 *
 * Safe to run multiple times. Wrapped in a single transaction so a partial
 * failure rolls back cleanly.
 *
 * Usage:
 *   cd backend && npx ts-node scripts/cleanup-pseudo-departments.ts
 */
import { PrismaClient, UserRole } from '@prisma/client';

const PSEUDO_NAMES = ['Inventory', 'Procurement', 'Finance'] as const;
// Roles that operate org-wide and don't belong to a single department. Safe
// to null their departmentId when we find them stuck on a pseudo-dept. LAB
// is included because labs serve multiple departments via the AdminDepartment
// join table — their primary departmentId is legacy and not load-bearing.
// USER / MANAGER / ADMIN are intentionally NOT here: if one of those is still
// pinned to a pseudo-dept, that's a real data anomaly that needs a human to
// triage (the script bails loudly via the refs check at the end).
const CROSS_DEPT_ROLES: UserRole[] = [
    UserRole.INVENTORY,
    UserRole.PROCUREMENT,
    UserRole.FINANCE,
    UserRole.LAB,
];

async function main() {
    const prisma = new PrismaClient();
    try {
        await prisma.$transaction(async (tx) => {
            const pseudo = await tx.department.findMany({
                where: { name: { in: [...PSEUDO_NAMES] } },
                select: { id: true, name: true },
            });

            if (pseudo.length === 0) {
                console.log('Nothing to do — no pseudo-departments found. Database is already clean.');
                return;
            }

            const pseudoIds = pseudo.map(d => d.id);
            console.log(`Found ${pseudo.length} pseudo-department row(s): ${pseudo.map(d => d.name).join(', ')}`);

            // Step 1: detach cross-departmental users
            const detachedUsers = await tx.user.updateMany({
                where: {
                    role: { in: CROSS_DEPT_ROLES },
                    departmentId: { in: pseudoIds },
                },
                data: { departmentId: null },
            });
            console.log(`Step 1: detached ${detachedUsers.count} cross-departmental user(s) from pseudo-depts.`);

            // Step 2: detach inventory items (only those still tied to the
            // pseudo-depts — they're supplies that should be unaffiliated).
            const detachedItems = await tx.inventoryItem.updateMany({
                where: { departmentId: { in: pseudoIds } },
                data: { departmentId: null },
            });
            console.log(`Step 2: detached ${detachedItems.count} inventory item(s) from pseudo-depts.`);

            // Step 3: refuse to delete if anything else still references the
            // pseudo-depts. This catches surprises — an indent, request, or
            // fixed asset still sitting in one of these would be lost data
            // (or worse, would silently fail on the FK) if we deleted blindly.
            // Project has no direct departmentId in the current schema —
            // it's referenced via inventoryLinks/indents/requests, so already
            // covered by the per-row checks above.
            for (const d of pseudo) {
                const [users, items, indents, requests, admins, fixedAssets] = await Promise.all([
                    tx.user.count({ where: { departmentId: d.id } }),
                    tx.inventoryItem.count({ where: { departmentId: d.id } }),
                    tx.indent.count({ where: { departmentId: d.id } }),
                    tx.componentRequest.count({ where: { departmentId: d.id } }),
                    tx.adminDepartment.count({ where: { departmentId: d.id } }),
                    tx.fixedAsset.count({ where: { departmentId: d.id } }),
                ]);
                const total = users + items + indents + requests + admins + fixedAssets;
                if (total > 0) {
                    // Surface the asset tags for FixedAsset specifically — those
                    // need a manual reassignment because FixedAsset.departmentId
                    // is required (non-nullable) in the schema, so we can't
                    // safely guess where they should go.
                    const fixedAssetTags = fixedAssets > 0
                        ? (await tx.fixedAsset.findMany({
                            where: { departmentId: d.id },
                            select: { assetTag: true, name: true },
                          })).map(a => `${a.assetTag} (${a.name})`).join(', ')
                        : '';
                    throw new Error(
                        `Refusing to delete pseudo-dept "${d.name}" — still referenced by ` +
                        `users=${users}, items=${items}, indents=${indents}, requests=${requests}, ` +
                        `admins=${admins}, fixedAssets=${fixedAssets}.` +
                        (fixedAssetTags ? `\n  Fixed assets needing manual reassignment: ${fixedAssetTags}` : '') +
                        `\n  Reassign these to a real department first.`
                    );
                }
            }

            // Step 4: delete the now-orphaned pseudo-dept rows.
            const deleted = await tx.department.deleteMany({
                where: { id: { in: pseudoIds } },
            });
            console.log(`Step 4: deleted ${deleted.count} pseudo-department row(s).`);
        });

        console.log('\nDone. The audit warning will stop flagging Inventory / Procurement / Finance.');
    } finally {
        await prisma.$disconnect();
    }
}

main().catch((e) => {
    console.error('\nCleanup failed (no changes committed):');
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});

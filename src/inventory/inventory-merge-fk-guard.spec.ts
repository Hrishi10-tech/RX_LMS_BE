import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'node:url';

/**
 * Schema-drift guard for InventoryService.mergeDuplicates.
 *
 * WHY THIS EXISTS
 * ---------------
 * mergeDuplicates() consolidates duplicate InventoryItem rows into one canonical
 * row, then deletes the emptied source rows. That delete is only safe because the
 * transaction FIRST re-points EVERY child that references the dupe:
 *   - RESTRICT children (ComponentRequest, BomListItem) would otherwise CRASH the
 *     delete with a foreign-key error — the exact "Cannot merge — active request
 *     points at the duplicate" bug this guard was born from.
 *   - CASCADE children (InventoryEvent, CustomColumnValue, InventoryItemProject)
 *     would be SILENTLY DELETED along with the dupe — data loss, no error.
 *   - SET NULL children (IndentItem) would be silently orphaned.
 *
 * THE FORWARD RISK this locks down: someone adds a NEW FK child to InventoryItem
 * later and forgets to teach mergeDuplicates about it. A RESTRICT child re-crashes
 * merge; a CASCADE child silently loses data. This test fails the build the moment
 * the set of FK children — or any of their onDelete actions — drifts from what
 * merge is built to handle, forcing that decision to be conscious.
 *
 * IF THIS TEST FAILS: a relation to InventoryItem was added or its onDelete
 * changed. Open InventoryService.mergeDuplicates, add/adjust re-point logic for
 * that child BEFORE the delete (mirror how the same onDelete class is already
 * handled), then update EXPECTED_CHILDREN below to match.
 *
 * Pure/static: parses prisma/schema.prisma, hits no DB — matches this harness's
 * "pure high-risk logic only" scope (see jest.config.js).
 */

// model name -> effective onDelete + how merge handles it. Ground-truthed against
// the live DB's pg_constraint (SELECT ... FROM pg_constraint WHERE confrelid =
// '"InventoryItem"'::regclass) on 2026-07-01.
const EXPECTED_CHILDREN: Record<string, { onDelete: string; mergeHandling: string }> = {
  ComponentRequest: { onDelete: 'Restrict', mergeHandling: 're-pointed via updateMany (RESTRICT — would block the delete)' },
  BomListItem: { onDelete: 'Restrict', mergeHandling: 're-pointed per-BOM with unique-key dedupe (RESTRICT — would block the delete)' },
  IndentItem: { onDelete: 'SetNull', mergeHandling: 're-pointed via updateMany (else silently orphaned)' },
  InventoryEvent: { onDelete: 'Cascade', mergeHandling: 're-pointed via updateMany (else silently deleted)' },
  CustomColumnValue: { onDelete: 'Cascade', mergeHandling: 're-pointed with dedupe (else silently deleted)' },
  InventoryItemProject: { onDelete: 'Cascade', mergeHandling: 're-pointed with dedupe (else silently deleted)' },
};

// ESM has no __dirname. `import.meta.url` is the equivalent, and this file
// is compiled as ESM so the test harness can load NestJS 12.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_PATH = path.resolve(HERE, '../../prisma/schema.prisma');

interface FkChild {
  model: string;
  optional: boolean;
  onDelete: string;
}

/**
 * Parse every model field that is a foreign key *to* InventoryItem, resolving the
 * effective onDelete. Only the FK-holding side matches (it carries
 * `@relation(fields: [...], references: [...])`); the back-relation side on
 * InventoryItem itself is a `Child[]` array with no `fields:` and is ignored.
 * When onDelete is omitted, Prisma's defaults apply: required -> Restrict,
 * optional -> SetNull (verified: ComponentRequest declares no action yet the DB
 * FK is RESTRICT).
 */
function parseInventoryItemFkChildren(schema: string): FkChild[] {
  const children: FkChild[] = [];
  let currentModel: string | null = null;
  for (const raw of schema.split('\n')) {
    const line = raw.trim();
    const modelMatch = line.match(/^model\s+(\w+)\s*\{/);
    if (modelMatch) {
      currentModel = modelMatch[1];
      continue;
    }
    if (line === '}') {
      currentModel = null;
      continue;
    }
    if (!currentModel) continue;
    // `<field> InventoryItem[?] @relation(...)` — the `InventoryItem` type token
    // must be bounded so `InventoryItemProject`/`InventoryEvent` fields never match.
    const rel = line.match(/^\w+\s+InventoryItem(\??)\s+@relation\((.*)\)/);
    if (!rel) continue;
    if (!/fields:\s*\[/.test(rel[2])) continue; // skip the back-relation side
    const optional = rel[1] === '?';
    const onDeleteMatch = rel[2].match(/onDelete:\s*(\w+)/);
    const onDelete = onDeleteMatch ? onDeleteMatch[1] : optional ? 'SetNull' : 'Restrict';
    children.push({ model: currentModel, optional, onDelete });
  }
  return children;
}

describe('InventoryItem merge — FK-child schema-drift guard', () => {
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  const children = parseInventoryItemFkChildren(schema);
  const byModel = new Map(children.map((c) => [c.model, c]));

  it('parser finds the schema relations (sanity)', () => {
    expect(children.length).toBeGreaterThanOrEqual(Object.keys(EXPECTED_CHILDREN).length);
  });

  it('has NO unexpected / newly-added FK child pointing at InventoryItem', () => {
    const found = children.map((c) => c.model).sort();
    const added = found.filter((m) => !EXPECTED_CHILDREN[m]);
    const removed = Object.keys(EXPECTED_CHILDREN).filter((m) => !byModel.has(m));
    // `added` non-empty => a new relation to InventoryItem exists. Teach
    // mergeDuplicates to re-point it BEFORE the delete, then list it in
    // EXPECTED_CHILDREN. A RESTRICT child re-crashes merge; a CASCADE child
    // silently loses data. `removed` non-empty => a child was dropped; prune it.
    expect({ added, removed }).toEqual({ added: [], removed: [] });
  });

  it('every FK child still has the onDelete action merge was built around', () => {
    for (const [model, spec] of Object.entries(EXPECTED_CHILDREN)) {
      const child = byModel.get(model);
      expect(child).toBeDefined();
      // A changed referential action can flip a child from "would orphan" to
      // "would crash" (or vice-versa) — re-check mergeDuplicates handles the new
      // action before bumping this expectation.
      expect(`${model} onDelete=${child?.onDelete}`).toBe(`${model} onDelete=${spec.onDelete}`);
    }
  });

  // --- guard self-tests: prove the parser actually bites on drift ---

  it('SELF-TEST: detects a newly-added FK child', () => {
    const synthetic = `
model FakeNewChild {
  id String @id
  inventoryItemId String
  inventoryItem InventoryItem @relation(fields: [inventoryItemId], references: [id], onDelete: Cascade)
}`;
    const parsed = parseInventoryItemFkChildren(synthetic);
    expect(parsed.map((c) => c.model)).toContain('FakeNewChild');
    expect(parsed.find((c) => c.model === 'FakeNewChild')?.onDelete).toBe('Cascade');
  });

  it('SELF-TEST: resolves Prisma default onDelete (required -> Restrict, optional -> SetNull)', () => {
    const synthetic = `
model FakeReq {
  inventoryItemId String
  inventoryItem InventoryItem @relation(fields: [inventoryItemId], references: [id])
}
model FakeOpt {
  inventoryItemId String?
  inventoryItem InventoryItem? @relation(fields: [inventoryItemId], references: [id])
}`;
    const parsed = parseInventoryItemFkChildren(synthetic);
    expect(parsed.find((c) => c.model === 'FakeReq')?.onDelete).toBe('Restrict');
    expect(parsed.find((c) => c.model === 'FakeOpt')?.onDelete).toBe('SetNull');
  });

  it('SELF-TEST: ignores the back-relation side (Child[] arrays, no fields:)', () => {
    const synthetic = `
model InventoryItem {
  id String @id
  componentRequests ComponentRequest[]
}`;
    expect(parseInventoryItemFkChildren(synthetic)).toHaveLength(0);
  });
});

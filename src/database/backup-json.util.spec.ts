import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compactBackupChunks, prepareBackupJson, prettyBackupChunks, writeChunks } from './backup-json.util';

/**
 * The backup files must stay byte-identical to what JSON.stringify produced
 * before the writer went table-by-table: restore hashes the parsed content and
 * compares it with _meta.contentSha256, and old and new files must read the
 * same. Each case below is compared against the plain JSON.stringify output.
 */

// Prisma's Decimal serialises through toJSON; this stands in for it.
class FakeDecimal {
  constructor(private readonly v: string) {}
  toJSON() { return this.v; }
}

const meta = {
  version: '3.0',
  timestamp: '2026-10-23T03:00:00.000Z',
  performedBy: 'cron:hourly',
  contentSha256: 'abc',
  tableCount: 3,
  rowCount: 3,
};

const sequences = [{ name: '"public"."x_seq"', lastValue: '12', isCalled: true }];

function build(data: Record<string, unknown[]>, seq: unknown = sequences) {
  const parts = prepareBackupJson(data, seq);
  return {
    parts,
    compact: [...compactBackupChunks(meta, parts)].join(''),
    pretty: [...prettyBackupChunks(meta, data, seq)].join(''),
  };
}

function expectIdentical(data: Record<string, unknown[]>, seq: unknown = sequences) {
  const { parts, compact, pretty } = build(data, seq);
  const v3 = { _meta: meta, data, sequences: seq };
  expect(compact).toBe(JSON.stringify(v3));
  expect(pretty).toBe(JSON.stringify(v3, null, 2));
  expect(parts.contentSha256).toBe(
    crypto.createHash('sha256').update(JSON.stringify({ data, sequences: seq })).digest('hex'),
  );
}

describe('backup JSON writer', () => {
  it('matches JSON.stringify on realistic rows', () => {
    expectIdentical({
      company: [{ id: 'c1', name: 'Acme', createdAt: new Date('2026-01-01T00:00:00Z') }],
      indent: [
        {
          id: 'i1',
          grandTotal: new FakeDecimal('1234.50'),
          notes: 'line one\nline two "quoted" \\ back',
          meta: { nested: { deep: [1, 2, { x: null }] }, empty: {}, list: [] },
          deletedAt: null,
          unicode: 'café — ₹ 日本',
        },
        { id: 'i2', grandTotal: new FakeDecimal('0.00'), notes: null, meta: null, deletedAt: null, unicode: '' },
      ],
      notification: [],
    });
  });

  it('matches with no tables at all', () => {
    expectIdentical({});
  });

  it('matches with only empty tables and no sequences', () => {
    expectIdentical({ a: [], b: [] }, []);
  });

  it('keeps JSON.stringify key order even for integer-like keys', () => {
    expectIdentical({ zeta: [{ id: 1 }], '2': [{ id: 2 }], alpha: [{ id: 3 }] });
  });

  it('drops undefined row fields exactly as JSON.stringify does', () => {
    expectIdentical({ user: [{ id: 'u1', name: undefined, role: 'LAB' }] });
  });

  it('writes the chunks to disk unchanged, multi-byte characters included', () => {
    const data = { note: [{ id: 'n1', text: 'café ₹ 日本 '.repeat(2000) }] };
    const { parts } = build(data);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-json-'));
    const file = path.join(dir, 'out.json');
    try {
      writeChunks(file, compactBackupChunks(meta, parts));
      expect(fs.readFileSync(file, 'utf-8')).toBe(JSON.stringify({ _meta: meta, data, sequences }));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

import * as crypto from 'crypto';
import * as fs from 'fs';

/**
 * Writes the v3 backup files table by table, byte-for-byte identical to what
 * `JSON.stringify(v3)` and `JSON.stringify(v3, null, 2)` used to produce.
 *
 * createBackup used to stringify the whole database three times: once to hash
 * `{ data, sequences }`, once for the compact restore file and once for the
 * pretty copy, with each full string alive at the same time as the rows. Here
 * every table is stringified once for the compact file and the hash, and the
 * pretty copy is produced one table at a time, so only one table's pretty text
 * is ever in memory.
 *
 * The output must not change by a single byte: restore recomputes
 * `sha256(JSON.stringify({ data, sequences }))` from the parsed file and
 * compares it with `_meta.contentSha256`, and old and new files have to read
 * the same. backup-json.util.spec.ts checks both files against JSON.stringify.
 */

/** Anything JSON.stringify accepts as a value; rows carry Dates and Decimals. */
type TableRows = unknown[];

export interface BackupJsonParts {
  /** `"model":[...]` for each table, in the order JSON.stringify(data) emits them. */
  tablePieces: string[];
  /** JSON.stringify(sequences). */
  sequencesJson: string;
  /** SHA-256 of JSON.stringify({ data, sequences }), without building that string. */
  contentSha256: string;
}

/**
 * Stringify each table once, and hash `{ data, sequences }` from those pieces.
 *
 * Object.keys gives the same order JSON.stringify walks (integer-like keys
 * first, then insertion order), so joining the pieces reproduces
 * JSON.stringify(data) exactly. Every value is an array, so no key is ever
 * skipped the way JSON.stringify skips an undefined value.
 */
export function prepareBackupJson(data: Record<string, TableRows>, sequences: unknown): BackupJsonParts {
  const tablePieces = Object.keys(data).map((model) => `${JSON.stringify(model)}:${JSON.stringify(data[model])}`);
  const sequencesJson = JSON.stringify(sequences);

  const hash = crypto.createHash('sha256');
  hash.update('{"data":{');
  tablePieces.forEach((piece, i) => {
    if (i > 0) hash.update(',');
    hash.update(piece);
  });
  hash.update('},"sequences":');
  hash.update(sequencesJson);
  hash.update('}');

  return { tablePieces, sequencesJson, contentSha256: hash.digest('hex') };
}

/**
 * The compact restore file, as chunks: `{"_meta":…,"data":{…},"sequences":…}`,
 * the key order of the v3 object literal.
 */
export function* compactBackupChunks(meta: unknown, parts: BackupJsonParts): Generator<string> {
  yield `{"_meta":${JSON.stringify(meta)},"data":{`;
  for (let i = 0; i < parts.tablePieces.length; i++) {
    yield i > 0 ? `,${parts.tablePieces[i]}` : parts.tablePieces[i];
  }
  yield `},"sequences":${parts.sequencesJson}}`;
}

/**
 * Re-indent a pretty-printed nested value. JSON.stringify(x, null, 2) of a
 * value nested `depth` spaces deep is the top-level output with that many
 * spaces after every newline; a newline can only be layout, because one inside
 * a string is escaped as `\n`.
 */
function nest(prettyJson: string, depth: number): string {
  return prettyJson.replace(/\n/g, `\n${' '.repeat(depth)}`);
}

/** The pretty copy for humans, as chunks: JSON.stringify(v3, null, 2). */
export function* prettyBackupChunks(
  meta: unknown,
  data: Record<string, TableRows>,
  sequences: unknown,
): Generator<string> {
  yield `{\n  "_meta": ${nest(JSON.stringify(meta, null, 2), 2)},\n  "data": `;
  const models = Object.keys(data);
  if (models.length === 0) {
    yield '{}';
  } else {
    yield '{\n';
    for (let i = 0; i < models.length; i++) {
      const sep = i < models.length - 1 ? ',\n' : '\n';
      yield `    ${JSON.stringify(models[i])}: ${nest(JSON.stringify(data[models[i]], null, 2), 4)}${sep}`;
    }
    yield '  }';
  }
  yield `,\n  "sequences": ${nest(JSON.stringify(sequences, null, 2), 2)}\n}`;
}

/**
 * Write chunks to a file without ever joining them into one string. Through
 * writeFileSync on the descriptor rather than writeSync, because writeFileSync
 * keeps writing until the whole chunk is down, where writeSync may stop short.
 */
export function writeChunks(filePath: string, chunks: Iterable<string>): void {
  const fd = fs.openSync(filePath, 'w');
  try {
    for (const chunk of chunks) fs.writeFileSync(fd, chunk);
  } finally {
    fs.closeSync(fd);
  }
}

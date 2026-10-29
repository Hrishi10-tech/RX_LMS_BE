import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';

/**
 * Does `uploads/` survive a restart?
 *
 * This is the one deploy question nobody could answer from the code. The
 * Dockerfile does `mkdir -p /app/uploads` INSIDE the image, so if the host has
 * no volume mounted there, every payment receipt, vendor form, customs receipt
 * and asset photo is destroyed on each redeploy. Nothing looks broken
 * afterwards — the database rows survive and keep pointing at files that are
 * no longer there — until somebody clicks an attachment and gets a 404.
 *
 * The configuration lives in the hosting platform, not in this repo, so the
 * app cannot read it. It can, however, MEASURE it: drop a marker on boot and
 * see whether it is still there on the next one. A marker that keeps
 * disappearing means the directory is ephemeral, whatever the dashboard says.
 *
 * Deliberately evidence-based rather than advisory. The previous answer to
 * "is there a volume?" was "ask the developer", and the developer was on
 * leave while the deploy that would destroy the files was being planned.
 */
export type UploadsPersistence = {
  /** 'persistent' | 'ephemeral' | 'unknown' (first boot — nothing to compare). */
  // 'object-storage': files live in S3, so the disk does not matter.
  state: 'persistent' | 'ephemeral' | 'unknown' | 'object-storage';
  /** How many times this process has booted and found its own marker. */
  survivedBoots: number;
  message: string;
};

type Marker = { firstSeen: string; lastBoot: string; boots: number };

const MARKER = '.persistence-probe.json';

export function checkUploadsPersistence(root: string): UploadsPersistence {
  const path = join(root, MARKER);
  const now = new Date().toISOString();

  try {
    mkdirSync(root, { recursive: true });
  } catch {
    return { state: 'unknown', survivedBoots: 0, message: `uploads directory ${root} is not writable` };
  }

  let previous: Marker | null = null;
  if (existsSync(path)) {
    try {
      previous = JSON.parse(readFileSync(path, 'utf8')) as Marker;
    } catch {
      previous = null;   // corrupt marker is the same as no marker
    }
  }

  const next: Marker = previous
    ? { firstSeen: previous.firstSeen, lastBoot: now, boots: (previous.boots ?? 0) + 1 }
    : { firstSeen: now, lastBoot: now, boots: 1 };

  try {
    writeFileSync(path, JSON.stringify(next));
  } catch {
    return { state: 'unknown', survivedBoots: 0, message: `cannot write to ${root}` };
  }

  if (previous) {
    return {
      state: 'persistent',
      survivedBoots: next.boots,
      message: `uploads/ has survived ${next.boots} boots (first seen ${previous.firstSeen}) — files are being kept`,
    };
  }

  // No marker. Three different situations look identical at this point, and
  // the first version of this conflated them — it reported 'ephemeral' on its
  // own first boot against a perfectly good volume, because "no marker" was
  // read as "the marker was wiped" when it actually meant "nothing has ever
  // written one". The discriminator is whether the directory holds FILES:
  // files that pre-date the probe are themselves proof the directory survived.
  const existingFiles = countFiles(root);
  if (existingFiles > 0) {
    return {
      state: 'persistent',
      survivedBoots: 1,
      message:
        `uploads/ holds ${existingFiles} file(s) that pre-date this check, so the directory `
        + 'has survived at least one restart. Marker written; later boots will confirm it.',
    };
  }

  // Empty and unmarked. Either genuinely the first boot of a fresh install, or
  // a wiped volume. The filesystem cannot tell those apart — but the database
  // can: a wipe leaves rows still pointing at files. The caller passes that
  // count in, because this module deliberately knows nothing about Prisma.
  return {
    state: 'unknown',
    survivedBoots: 0,
    message: 'uploads/ is empty and unmarked — the next restart will show whether it persists',
  };
}

/**
 * Sharpen 'unknown' into a verdict using the database.
 *
 * A fresh install has no marker AND no attachment rows. A container whose
 * volume is missing has no marker but plenty of rows — files were uploaded,
 * recorded, and then the directory came back empty. That is the case worth
 * shouting about.
 */
export function refineWithAttachmentCount(
  probe: UploadsPersistence,
  attachmentRows: number,
): UploadsPersistence {
  if (probe.state !== 'unknown' || attachmentRows <= 0) return probe;
  return {
    state: 'ephemeral',
    survivedBoots: 0,
    message:
      `uploads/ is EMPTY of its marker but the database holds ${attachmentRows} attachment reference(s). `
      + 'The directory did not survive the last restart: those files are gone, and every future '
      + 'redeploy will destroy the ones uploaded since. Mount a persistent volume at the uploads path.',
  };
}

/** Files under `root`, ignoring the marker itself. Bounded, so a large uploads
 *  directory cannot turn a boot check into a long walk. */
function countFiles(root: string, budget = 50): number {
  let seen = 0;
  const walk = (dir: string): void => {
    if (seen >= budget) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    for (const entry of entries) {
      if (seen >= budget) return;
      if (entry === MARKER) continue;
      const full = join(dir, entry);
      try {
        if (statSync(full).isDirectory()) walk(full);
        else seen += 1;
      } catch { /* vanished mid-walk */ }
    }
  };
  walk(root);
  return seen;
}

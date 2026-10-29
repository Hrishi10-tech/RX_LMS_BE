import { normaliseItemName } from './item-name.util';

/**
 * Reading a Component Database download back in, to put the shelf back the
 * way it was.
 *
 * The download (ExportsService.buildInventoryWorkbook) is the inventory team's
 * own copy of the shelf. Taken before an upgrade, or before a big change, it
 * is the record to restore from if the counts come out wrong — without
 * re-counting, and without asking the Super Admin to roll back the whole
 * database (which would undo every indent and request made since).
 *
 * Pure on purpose: rows in, plain objects out. The service owns the database;
 * this owns what a cell means, so it can be tested without either.
 *
 * Files from before allotments were exported (the v2 download) have no
 * "Allotments" sheet. For those the projects are still restored as tags, and
 * the reserved quantities and per-project locations already in the app are
 * kept — the file has nothing to say about them.
 */

/** Same key the unique index uses: trimmed, runs of space collapsed, case ignored. */
export const nameKey = (s: unknown): string => normaliseItemName(String(s ?? '')).toLowerCase();

const cell = (v: unknown): string => (v === null || v === undefined ? '' : String(v).trim());
const headerKey = (h: unknown): string => cell(h).toLowerCase().replace(/\s+/g, '');

/** Built-in columns of the download. Everything else is a custom column. */
const BUILT_IN: Record<string, string> = {
  'sno': 'sno', 's.no': 'sno',
  'itemname': 'name', 'stock': 'stock', 'unit': 'unit',
  'rackaddress': 'rack', 'container': 'container', 'tray': 'tray',
  'category': 'category', 'department': 'department', 'projects': 'projects',
  'shared': 'shared', 'status': 'status',
  'totalreceived': 'totalReceived', 'totalissued': 'totalIssued',
  'totalreturned': 'totalReturned', 'totaldisposed': 'totalDisposed',
  'lastedited': 'lastEdited', 'lasteditedby': 'lastEditedBy',
};

export const TOTAL_FIELDS = ['totalReceived', 'totalIssued', 'totalReturned', 'totalDisposed'] as const;
export type TotalField = (typeof TOTAL_FIELDS)[number];

export interface FileItem {
  /** Spreadsheet row number, as Excel shows it. */
  row: number;
  name: string;
  key: string;
  department: string;
  stock: number;
  unit: string;
  rack: string;
  container: string;
  tray: string;
  category: string;
  shared: boolean | null;
  projects: string[];
  totals: Partial<Record<TotalField, number>>;
  /** Custom column header → value, as written in the file. */
  custom: Record<string, string>;
}

export interface FileAllotment {
  row: number;
  key: string;
  department: string;
  project: string;
  qty: number;
  rack: string;
  container: string;
  tray: string;
}

export interface ParsedRestoreFile {
  items: FileItem[];
  /** null when the file has no Allotments sheet (a download from before they were exported). */
  allotments: FileAllotment[] | null;
  /** Custom column headers present in the file. */
  customHeaders: string[];
  /** What the download's Info sheet says about how it was taken, when it has one. */
  info: { downloadedAt?: string; filters?: string };
  problems: string[];
}

/** A number from a cell, or null when it is not one. Blank is null, not 0. */
export function cellNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = cell(v).replace(/,/g, '');
  if (s === '') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function splitProjects(v: unknown): string[] {
  return cell(v).split(/[,;|]/).map((p) => normaliseItemName(p)).filter(Boolean);
}

/**
 * Read the Components sheet (and the Allotments / Info sheets when present).
 * `sheets` maps sheet name → rows as arrays (XLSX `sheet_to_json(ws, { header: 1 })`).
 * `liveCustomColumns` are the custom column names that exist today — a header
 * matching one of them is restored into it; a lone "projects" header that
 * matches none is the retired v2 projects column and is read as project names.
 */
export function parseRestoreSheets(
  sheets: Record<string, unknown[][]>,
  liveCustomColumns: string[],
): ParsedRestoreFile {
  const problems: string[] = [];
  const names = Object.keys(sheets);
  const componentsName = names.find((n) => n.trim().toLowerCase() === 'components') ?? names[0];
  const rows = (componentsName && sheets[componentsName]) || [];
  const header = (rows[0] ?? []).map(cell);
  const keys = header.map(headerKey);

  if (!keys.includes('itemname') || !keys.includes('stock')) {
    return {
      items: [], allotments: null, customHeaders: [], info: {},
      problems: ['This is not a Component Database download — it needs the "Item Name" and "Stock" columns. Use the Download button on this page to make one.'],
    };
  }

  const liveCustom = new Set(liveCustomColumns.map(headerKey));
  // Header index → what it holds. A header that is both a built-in name and
  // a live custom column ("Projects" vs a custom "projects") goes to the
  // built-in on its FIRST occurrence; a second one is the custom column.
  const seen = new Set<string>();
  const role: Array<{ kind: 'builtin'; field: string } | { kind: 'custom'; header: string } | { kind: 'projects' } | null> =
    keys.map((k, i) => {
      if (!k) return null;
      const builtin = BUILT_IN[k] ?? BUILT_IN[cell(header[i]).toLowerCase()];
      if (builtin && !seen.has(builtin)) { seen.add(builtin); return { kind: 'builtin', field: builtin }; }
      if (liveCustom.has(k)) return { kind: 'custom', header: header[i] };
      if (builtin === 'projects') return { kind: 'projects' };
      return { kind: 'custom', header: header[i] };
    });
  const customHeaders = role.flatMap((r) => (r?.kind === 'custom' ? [r.header] : []));

  const items: FileItem[] = [];
  for (let r = 1; r < rows.length; r++) {
    const raw = rows[r] ?? [];
    if (!raw.some((c) => cell(c) !== '')) continue;
    const f: Record<string, unknown> = {};
    const custom: Record<string, string> = {};
    const projects: string[] = [];
    role.forEach((ro, i) => {
      if (!ro) return;
      if (ro.kind === 'builtin') f[ro.field] = raw[i];
      else if (ro.kind === 'custom') custom[ro.header] = cell(raw[i]);
      else projects.push(...splitProjects(raw[i]));
    });
    const name = normaliseItemName(cell(f.name));
    const rowNo = r + 1;
    if (!name) { problems.push(`Row ${rowNo}: no item name — skipped.`); continue; }
    const stock = cellNumber(f.stock);
    if (stock === null || stock < 0) {
      problems.push(`Row ${rowNo} (${name}): stock "${cell(f.stock)}" is not a number of 0 or more — skipped.`);
      continue;
    }
    const totals: FileItem['totals'] = {};
    for (const t of TOTAL_FIELDS) {
      if (!(t in f)) continue;
      const n = cellNumber(f[t]);
      if (n !== null && n >= 0) totals[t] = n;
    }
    const sharedCell = cell(f.shared).toLowerCase();
    items.push({
      row: rowNo,
      name,
      key: nameKey(name),
      department: normaliseItemName(cell(f.department)),
      stock: round2(stock),
      unit: cell(f.unit),
      rack: cell(f.rack),
      container: cell(f.container),
      tray: cell(f.tray),
      category: cell(f.category).toUpperCase(),
      shared: 'shared' in f && sharedCell !== '' ? ['yes', 'true', 'y', '1'].includes(sharedCell) : null,
      projects: dedupeNames([...splitProjects(f.projects), ...projects]),
      totals,
      custom,
    });
  }

  return {
    items,
    allotments: parseAllotments(sheets, names, problems),
    customHeaders,
    info: parseInfo(sheets, names),
    problems,
  };
}

function parseAllotments(sheets: Record<string, unknown[][]>, names: string[], problems: string[]): FileAllotment[] | null {
  const sheetName = names.find((n) => n.trim().toLowerCase() === 'allotments');
  if (!sheetName) return null;
  const rows = sheets[sheetName] ?? [];
  const keys = (rows[0] ?? []).map(headerKey);
  const at = (k: string) => keys.indexOf(k);
  const iName = at('itemname'), iDept = at('department'), iProj = at('project'), iQty = at('reserved');
  const iRack = at('rackaddress'), iCont = at('container'), iTray = at('tray');
  if (iName < 0 || iProj < 0) {
    problems.push('The Allotments sheet has no "Item Name" / "Project" columns — reservations in this file were not read.');
    return null;
  }
  const out: FileAllotment[] = [];
  for (let r = 1; r < rows.length; r++) {
    const raw = rows[r] ?? [];
    if (!raw.some((c) => cell(c) !== '')) continue;
    const name = normaliseItemName(cell(raw[iName]));
    const project = normaliseItemName(cell(raw[iProj]));
    if (!name || !project) continue;
    const qty = iQty >= 0 ? cellNumber(raw[iQty]) ?? 0 : 0;
    if (qty < 0) { problems.push(`Allotments row ${r + 1} (${name}): reserved quantity below 0 — skipped.`); continue; }
    out.push({
      row: r + 1, key: nameKey(name), department: iDept >= 0 ? normaliseItemName(cell(raw[iDept])) : '',
      project, qty: round2(qty),
      rack: iRack >= 0 ? cell(raw[iRack]) : '', container: iCont >= 0 ? cell(raw[iCont]) : '', tray: iTray >= 0 ? cell(raw[iTray]) : '',
    });
  }
  return out;
}

function parseInfo(sheets: Record<string, unknown[][]>, names: string[]): ParsedRestoreFile['info'] {
  const sheetName = names.find((n) => n.trim().toLowerCase() === 'info');
  if (!sheetName) return {};
  const info: ParsedRestoreFile['info'] = {};
  for (const raw of sheets[sheetName] ?? []) {
    const k = headerKey(raw?.[0]);
    if (k === 'downloadedat') info.downloadedAt = cell(raw[1]);
    if (k === 'filters') info.filters = cell(raw[1]);
  }
  return info;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function dedupeNames(list: string[]): string[] {
  const seen = new Set<string>();
  return list.filter((n) => {
    const k = n.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** One project link, as compared and as written. */
export interface LinkSpec {
  project: string;
  qty: number;
  rack: string;
  container: string;
  tray: string;
}

/**
 * The project links an item should have according to the file.
 *
 * With an Allotments sheet the file is complete: the Projects column plus each
 * allotment row, carrying its reserved quantity and location. Without one
 * (an older download) only the project NAMES are known; quantities and
 * locations are taken from what the app already holds for that project, so
 * restoring the tags never wipes a reservation the file cannot see.
 */
export function fileLinksFor(
  item: Pick<FileItem, 'key' | 'department' | 'projects'>,
  allotments: FileAllotment[] | null,
  appLinks: LinkSpec[],
): LinkSpec[] {
  const byKey = new Map<string, LinkSpec>();
  const appByKey = new Map(appLinks.map((l) => [l.project.toLowerCase(), l]));
  for (const p of item.projects) {
    const app = allotments ? undefined : appByKey.get(p.toLowerCase());
    byKey.set(p.toLowerCase(), app ? { ...app } : { project: p, qty: 0, rack: '', container: '', tray: '' });
  }
  if (allotments) {
    const dept = item.department.toLowerCase();
    for (const a of allotments) {
      if (a.key !== item.key) continue;
      if (a.department && dept && a.department.toLowerCase() !== dept) continue;
      byKey.set(a.project.toLowerCase(), { project: a.project, qty: a.qty, rack: a.rack, container: a.container, tray: a.tray });
    }
  }
  return sortLinks([...byKey.values()]);
}

export function sortLinks(links: LinkSpec[]): LinkSpec[] {
  return [...links].sort((a, b) => a.project.toLowerCase().localeCompare(b.project.toLowerCase()));
}

export function sameLinks(a: LinkSpec[], b: LinkSpec[]): boolean {
  const x = sortLinks(a), y = sortLinks(b);
  return x.length === y.length && x.every((l, i) =>
    l.project.toLowerCase() === y[i].project.toLowerCase() &&
    round2(l.qty) === round2(y[i].qty) &&
    l.rack === y[i].rack && l.container === y[i].container && l.tray === y[i].tray);
}

/** "Gateway, Watch (5 reserved · H2 / Box 1 / 3)" — how a set of links reads in the preview. */
export function describeLinks(links: LinkSpec[]): string {
  if (links.length === 0) return '—';
  return sortLinks(links).map((l) => {
    const loc = [l.rack, l.container, l.tray].filter(Boolean).join(' / ');
    const extra = [l.qty > 0 ? `${l.qty} reserved` : '', loc].filter(Boolean).join(' · ');
    return extra ? `${l.project} (${extra})` : l.project;
  }).join(', ');
}

export type StockChoice = 'file' | 'keep' | 'add';

/** The count after a choice. "add" is the app's count plus the file's. */
export function chosenStock(choice: StockChoice, app: number, file: number): number {
  if (choice === 'keep') return round2(app);
  if (choice === 'add') return round2(app + file);
  return round2(file);
}

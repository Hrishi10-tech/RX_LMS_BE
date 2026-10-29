import { parseRestoreSheets, fileLinksFor, sameLinks, chosenStock, describeLinks, nameKey } from './inventory-restore.util';

/**
 * The file people restore from is the Component Database download. These use
 * the exact header row of the v2 download production makes today (including
 * its second, retired "projects" column) and of the current one (Allotments
 * and Info sheets), so a change to either side that breaks the round trip
 * fails here first.
 */
const V2_HEADER = [
  'S.No', 'Item Name', 'Stock', 'Unit', 'Rack Address', 'Container', 'Tray', 'Category', 'Department',
  'Projects', 'Shared', 'Status', 'Total Received', 'Total Issued', 'Total Returned', 'Total Disposed',
  'Last Edited', 'Last Edited By', 'projects',
];

const v2Row = (over: Partial<Record<string, unknown>> = {}) => {
  const base: Record<string, unknown> = {
    'S.No': 1, 'Item Name': '0.047uF/10%/16V/0402', Stock: 183, Unit: 'NOS', 'Rack Address': 'H2',
    Container: 'Watch Components -1', Tray: '12', Category: 'ELECTRONIC_PASSIVE', Department: 'Hardware',
    Projects: '', Shared: 'No', Status: 'AVAILABLE', 'Total Received': 183, 'Total Issued': 0,
    'Total Returned': 0, 'Total Disposed': 0, 'Last Edited': '', 'Last Edited By': '', projects: 'Watch',
    ...over,
  };
  return V2_HEADER.map((h) => base[h]);
};

describe('parseRestoreSheets — a v2 download', () => {
  const parsed = parseRestoreSheets({ Components: [V2_HEADER, v2Row()] }, []);

  it('reads the count, location and department', () => {
    expect(parsed.items).toHaveLength(1);
    const it = parsed.items[0];
    expect(it).toMatchObject({ row: 2, name: '0.047uF/10%/16V/0402', stock: 183, rack: 'H2', container: 'Watch Components -1', tray: '12', department: 'Hardware', shared: false });
  });

  it('reads the retired lowercase "projects" column as project names, not a custom column', () => {
    expect(parsed.items[0].projects).toEqual(['Watch']);
    expect(parsed.customHeaders).toEqual([]);
  });

  it('has no Allotments sheet, so reservations are unknown rather than zero', () => {
    expect(parsed.allotments).toBeNull();
  });

  it('has no Info sheet', () => {
    expect(parsed.info.downloadedAt).toBeUndefined();
  });
});

describe('parseRestoreSheets — names and bad rows', () => {
  it('collapses stray spaces the way the app stores names', () => {
    const p = parseRestoreSheets({ Components: [V2_HEADER, v2Row({ 'Item Name': ' Female to  Female Wire ' })] }, []);
    expect(p.items[0].name).toBe('Female to Female Wire');
    expect(p.items[0].key).toBe(nameKey('female to female wire'));
  });

  it('skips and reports a row whose stock is not a number, instead of reading it as 0', () => {
    const p = parseRestoreSheets({ Components: [V2_HEADER, v2Row({ Stock: 'lots' })] }, []);
    expect(p.items).toHaveLength(0);
    expect(p.problems[0]).toContain('not a number');
  });

  it('refuses a sheet that is not a download', () => {
    const p = parseRestoreSheets({ Sheet1: [['Name', 'Qty'], ['x', 1]] }, []);
    expect(p.items).toHaveLength(0);
    expect(p.problems[0]).toContain('not a Component Database download');
  });

  it('treats a header matching a live custom column as that column', () => {
    const p = parseRestoreSheets({ Components: [[...V2_HEADER.slice(0, -1), 'Supplier'], [...v2Row().slice(0, -1), 'Mouser']] }, ['Supplier']);
    expect(p.items[0].custom).toEqual({ Supplier: 'Mouser' });
  });
});

describe('parseRestoreSheets — a current download', () => {
  const header = V2_HEADER.slice(0, -1);
  const sheets = {
    Components: [header, v2Row({ Projects: 'Gateway, Watch' }).slice(0, -1)],
    Allotments: [
      ['Item Name', 'Department', 'Project', 'Reserved', 'Rack Address', 'Container', 'Tray'],
      ['0.047uF/10%/16V/0402', 'Hardware', 'Watch', 60, 'B1', 'Bench', ''],
      ['0.047uF/10%/16V/0402', 'Hardware', 'Gateway', 0, '', '', ''],
    ],
    Info: [['Downloaded at', '2026-10-23T10:00:00.000Z'], ['Filters', 'none']],
  };
  const parsed = parseRestoreSheets(sheets, []);

  it('reads the allotments with their quantity and location', () => {
    expect(parsed.allotments).toHaveLength(2);
    expect(parsed.allotments![0]).toMatchObject({ project: 'Watch', qty: 60, rack: 'B1', container: 'Bench' });
  });

  it('reads the Info sheet', () => {
    expect(parsed.info).toEqual({ downloadedAt: '2026-10-23T10:00:00.000Z', filters: 'none' });
  });

  it('builds the links from the file alone when it has allotments', () => {
    const links = fileLinksFor(parsed.items[0], parsed.allotments, [{ project: 'Watch', qty: 5, rack: '', container: '', tray: '' }]);
    expect(links).toEqual([
      { project: 'Gateway', qty: 0, rack: '', container: '', tray: '' },
      { project: 'Watch', qty: 60, rack: 'B1', container: 'Bench', tray: '' },
    ]);
  });
});

describe('fileLinksFor — a file without allotments', () => {
  it('keeps the reservation the app holds for a project the file still names', () => {
    const app = [{ project: 'Watch', qty: 10, rack: 'B1', container: '', tray: '' }];
    const links = fileLinksFor({ key: 'x', department: 'Hardware', projects: ['Watch'] }, null, app);
    expect(sameLinks(links, app)).toBe(true);
  });

  it('adds a project the file names that the app lacks, with nothing reserved', () => {
    const links = fileLinksFor({ key: 'x', department: 'Hardware', projects: ['Watch'] }, null, []);
    expect(links).toEqual([{ project: 'Watch', qty: 0, rack: '', container: '', tray: '' }]);
  });
});

describe('chosenStock', () => {
  it('file / keep / add', () => {
    expect(chosenStock('file', 64, 50)).toBe(50);
    expect(chosenStock('keep', 64, 50)).toBe(64);
    expect(chosenStock('add', 64, 50)).toBe(114);
  });

  it('does not invent float noise', () => {
    expect(chosenStock('add', 0.1, 0.2)).toBe(0.3);
  });
});

describe('describeLinks', () => {
  it('reads like the preview shows it', () => {
    expect(describeLinks([{ project: 'Watch', qty: 5, rack: 'H2', container: 'Box', tray: '3' }, { project: 'Gateway', qty: 0, rack: '', container: '', tray: '' }]))
      .toBe('Gateway, Watch (5 reserved · H2 / Box / 3)');
    expect(describeLinks([])).toBe('—');
  });
});

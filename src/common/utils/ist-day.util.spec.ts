import { isBeforeTodayIST, fmtDateIST } from './ist-day.util';

describe('isBeforeTodayIST', () => {
  // 22 Oct 2026, 15:00 IST = 09:30 UTC.
  const now = new Date('2026-10-22T09:30:00Z');

  it("today's date is not the past, whatever time of day it is sent as", () => {
    expect(isBeforeTodayIST(new Date('2026-10-22'), now)).toBe(false);          // bare date → 05:30 IST
    expect(isBeforeTodayIST(new Date('2026-10-22T06:30:00Z'), now)).toBe(false); // 12:00 IST, before "now"
    expect(isBeforeTodayIST(new Date('2026-10-21T18:31:00Z'), now)).toBe(false); // 00:01 IST today
  });

  it('yesterday is the past', () => {
    expect(isBeforeTodayIST(new Date('2026-10-21'), now)).toBe(true);
    expect(isBeforeTodayIST(new Date('2026-10-21T18:29:00Z'), now)).toBe(true); // 23:59 IST yesterday
  });

  it('tomorrow is not', () => {
    expect(isBeforeTodayIST(new Date('2026-10-23'), now)).toBe(false);
  });
});

describe('fmtDateIST', () => {
  it('reads the date in India time, not the server\'s UTC', () => {
    // 01:00 IST on 24 Oct is still 23 Oct in UTC.
    expect(fmtDateIST(new Date('2026-10-23T19:30:00Z'))).toBe('24 Oct 2026');
    expect(fmtDateIST(null)).toBe('');
  });
});

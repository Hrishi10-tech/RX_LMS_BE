import { dedupeNotificationRows } from './notification-dedupe.util';

describe('dedupeNotificationRows', () => {
  const live = new Set(['fin1', 'fin2', 'u1']);

  it('keeps one row per person per indent, however many indents are in the batch', () => {
    const rows = ['IND-1', 'IND-2', 'IND-3'].flatMap((id) =>
      ['fin1', 'fin2'].map((userId) => ({ userId, relatedEntityId: id, title: `Awaiting payment ${id}` })),
    );
    const out = dedupeNotificationRows(rows, live);
    expect(out).toHaveLength(6);
    expect(out.filter((r) => r.userId === 'fin1').map((r) => r.relatedEntityId)).toEqual(['IND-1', 'IND-2', 'IND-3']);
  });

  it('still collapses the same person listed twice for the same event', () => {
    const rows = [
      { userId: 'u1', relatedEntityId: 'IND-1', title: 'Needs approval' },
      { userId: 'u1', relatedEntityId: 'IND-1', title: 'Needs approval' },
    ];
    expect(dedupeNotificationRows(rows, live)).toHaveLength(1);
  });

  it('drops recipients who no longer exist', () => {
    expect(dedupeNotificationRows([{ userId: 'gone', relatedEntityId: 'X' }], live)).toHaveLength(0);
  });
});

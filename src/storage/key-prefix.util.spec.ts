import { normaliseKeyPrefix } from './key-prefix.util';

describe('normaliseKeyPrefix', () => {
  it('is empty when unset, so files sit at the top of the bucket as before', () => {
    expect(normaliseKeyPrefix(undefined)).toBe('');
    expect(normaliseKeyPrefix('')).toBe('');
    expect(normaliseKeyPrefix('  /  ')).toBe('');
  });

  it('reads every spelling of one folder the same way', () => {
    for (const raw of ['prod-files', 'prod-files/', '/prod-files/', 'prod-files//', ' prod-files ']) {
      expect(normaliseKeyPrefix(raw)).toBe('prod-files/');
    }
  });

  it('keeps nested folders and drops path tricks', () => {
    expect(normaliseKeyPrefix('lms/prod-files')).toBe('lms/prod-files/');
    expect(normaliseKeyPrefix('../prod-files/./x')).toBe('prod-files/x/');
    expect(normaliseKeyPrefix('a\\b')).toBe('a/b/');
  });
});

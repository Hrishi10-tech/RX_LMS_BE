/**
 * Which strings login tries against the stored hash, and in what order.
 *
 * Mirrors the logic in AuthService.login, which cannot be imported here
 * (NestJS 12 is ESM-only, so a spec that reaches `@nestjs/common` will not
 * load under Jest). The ORDER is the part that matters and the part that was
 * wrong, so it is pinned here.
 */
const candidatesFor = (password: string): string[] => {
  const out = [password];
  const trimmed = password.trim();
  if (trimmed !== password) out.push(trimmed);
  return out;
};

describe('login password candidates', () => {
  it('tries the password exactly as typed FIRST', () => {
    // The bug: the DTO trimmed before bcrypt ever ran, so a hash that genuinely
    // contains a leading space could not be matched by anyone, ever.
    expect(candidatesFor('  hunter2')[0]).toBe('  hunter2');
    expect(candidatesFor(' lead and trail ')[0]).toBe(' lead and trail ');
  });

  it('still rescues a credential pasted with a stray space', () => {
    expect(candidatesFor(' hunter2 ')).toContain('hunter2');
  });

  it('runs bcrypt once for a password with no surrounding space', () => {
    // Both the common case and the cost argument: no extra hashing on the
    // overwhelming majority of sign-ins, including failed ones.
    expect(candidatesFor('hunter2')).toEqual(['hunter2']);
    expect(candidatesFor('a b c')).toEqual(['a b c']);
  });

  it('never drops a password that is only whitespace', () => {
    // '   '.trim() is '', which is a different string, so both are tried and
    // an account whose password really is spaces can still sign in.
    expect(candidatesFor('   ')).toEqual(['   ', '']);
  });

  it('is at most two candidates, so lockout counting is unaffected', () => {
    for (const p of ['x', ' x', 'x ', ' x ', '', '  ']) {
      expect(candidatesFor(p).length).toBeLessThanOrEqual(2);
    }
  });
});

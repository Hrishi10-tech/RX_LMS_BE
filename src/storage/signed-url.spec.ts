import { signReadUrl, verifyReadSignature, assertSafeStorageKey } from './signed-url';

describe('signed file links', () => {
  beforeAll(() => { process.env.URL_SIGNING_SECRET = 'x'.repeat(40); });

  const sigOf = (url: string) => decodeURIComponent(url.split('sig=')[1]);

  it('a link opens the file it was made for, through the app, not the bucket', () => {
    const url = signReadUrl('fixed-assets_a/photo.jpg');
    expect(url.startsWith('/api/storage/serve/fixed-assets_a/photo.jpg?sig=')).toBe(true);
    expect(verifyReadSignature('fixed-assets_a/photo.jpg', sigOf(url))).toBe('fixed-assets_a/photo.jpg');
  });

  it('a link for one file does not open another', () => {
    const url = signReadUrl('fixed-assets_a/photo.jpg');
    expect(() => verifyReadSignature('payment-receipts/secret.pdf', sigOf(url))).toThrow();
  });

  it('an expired link is refused', () => {
    const url = signReadUrl('a/b.png', -10);
    expect(() => verifyReadSignature('a/b.png', sigOf(url))).toThrow();
  });

  it.each(['../etc/passwd', '/abs/key', 'a\\b', 'C:/x'])('refuses unsafe key %s', (k) => {
    expect(() => assertSafeStorageKey(k)).toThrow();
  });
});

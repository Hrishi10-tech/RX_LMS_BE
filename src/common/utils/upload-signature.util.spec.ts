import { looksLikeImageOrVideo } from './upload-signature.util';

/** Pad to 32 bytes the way a real file's head would be. */
const head = (...bytes: number[]) => {
  const b = Buffer.alloc(32);
  Buffer.from(bytes).copy(b);
  return b;
};

/** A real 40-byte-DIB BMP header: pixel data at 54. */
const bmp = () => {
  const b = Buffer.alloc(32);
  b.write('BM', 0, 'latin1');
  b.writeUInt32LE(1000, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  return b;
};

/** An ISO-BMFF ftyp box of `size` bytes with major brand `brand`. */
const ftyp = (size: number, brand: string) => {
  const b = Buffer.alloc(32);
  b.writeUInt32BE(size, 0);
  b.write('ftyp', 4, 'latin1');
  b.write(brand, 8, 'latin1');
  return b;
};

describe('looksLikeImageOrVideo', () => {
  it('accepts the common image signatures', () => {
    expect(looksLikeImageOrVideo(head(0xff, 0xd8, 0xff, 0xe0))).toBe(true);           // JPEG
    expect(looksLikeImageOrVideo(head(0x89, 0x50, 0x4e, 0x47))).toBe(true);           // PNG
    expect(looksLikeImageOrVideo(Buffer.from('GIF89a' + '\0'.repeat(26), 'latin1'))).toBe(true);
    const webp = Buffer.alloc(32);
    webp.write('RIFF', 0, 'latin1');
    webp.write('WEBP', 8, 'latin1');
    expect(looksLikeImageOrVideo(webp)).toBe(true);
  });

  it('accepts a real BMP header', () => {
    expect(looksLikeImageOrVideo(bmp())).toBe(true);
  });

  it('refuses anything that merely starts with "BM"', () => {
    expect(looksLikeImageOrVideo(Buffer.from('BM this is a text file, not a bitmap', 'latin1'))).toBe(false);
    const badDib = bmp();
    badDib.writeUInt32LE(41, 14);
    expect(looksLikeImageOrVideo(badDib)).toBe(false);
    const overlap = bmp();
    overlap.writeUInt32LE(20, 10); // pixel data inside the headers
    expect(looksLikeImageOrVideo(overlap)).toBe(false);
  });

  it('refuses a BMP when given too few bytes to check it', () => {
    expect(looksLikeImageOrVideo(bmp().subarray(0, 12))).toBe(false);
  });

  it('accepts MP4, MOV and HEIC ftyp boxes', () => {
    expect(looksLikeImageOrVideo(ftyp(24, 'isom'))).toBe(true);
    expect(looksLikeImageOrVideo(ftyp(20, 'qt  '))).toBe(true);
    expect(looksLikeImageOrVideo(ftyp(24, 'heic'))).toBe(true);
    // 12 bytes is enough for ftyp (what the requests/indents routes pass).
    expect(looksLikeImageOrVideo(ftyp(24, 'mp42').subarray(0, 12))).toBe(true);
  });

  it('refuses "ftyp" without a plausible box around it', () => {
    expect(looksLikeImageOrVideo(Buffer.from('<!--ftyp--><script>alert(1)</script>', 'latin1'))).toBe(false);
    expect(looksLikeImageOrVideo(ftyp(8, 'isom'))).toBe(false);      // smaller than an ftyp can be
    expect(looksLikeImageOrVideo(ftyp(22, 'isom'))).toBe(false);     // not whole brands
    expect(looksLikeImageOrVideo(ftyp(4096, 'isom'))).toBe(false);   // implausibly large
    expect(looksLikeImageOrVideo(ftyp(24, '\x00\x01\x02\x03'))).toBe(false);
  });

  it('refuses SVG and other text', () => {
    expect(looksLikeImageOrVideo(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg">', 'latin1'))).toBe(false);
    expect(looksLikeImageOrVideo(Buffer.from('<?xml version="1.0"?><svg>', 'latin1'))).toBe(false);
    expect(looksLikeImageOrVideo(head(0x4d, 0x5a))).toBe(false); // MZ executable
  });
});

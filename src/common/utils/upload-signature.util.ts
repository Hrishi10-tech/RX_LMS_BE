import * as fs from 'fs';

/**
 * File-signature checks for uploads.
 *
 * The MIME type on an upload is client-supplied and trivially spoofed, and the
 * extension is just as controllable. So after a file lands on disk we read its
 * first bytes and compare them against known image/video magic sequences: an
 * attacker who renames `evil.exe` to `cute.png` still carries an MZ header
 * (0x4D 0x5A) and is caught here.
 *
 * Extracted from the feedback controller so the component-request attachment
 * path shares the same implementation. Two copies of a security check is one
 * copy that quietly falls behind the other.
 */

/** First `n` bytes of a file. IMAGE_VIDEO_HEAD_BYTES is enough for every signature below. */
export function readFirstBytes(filePath: string, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    fs.open(filePath, 'r', (err, fd) => {
      if (err) return reject(err);
      const buf = Buffer.alloc(n);
      fs.read(fd, buf, 0, n, 0, (rerr) => {
        fs.close(fd, () => {});
        if (rerr) return reject(rerr);
        resolve(buf);
      });
    });
  });
}

/** How many leading bytes looksLikeImageOrVideo needs to judge every format (BMP needs 18). */
export const IMAGE_VIDEO_HEAD_BYTES = 32;

// The DIB header sizes real BMPs carry: BITMAPCOREHEADER (12), INFOHEADER (40),
// the two Adobe variants (52, 56), OS/2 v2 (64), V4 (108) and V5 (124).
const BMP_DIB_HEADER_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

/**
 * A BMP is "BM", then the file size, 4 reserved bytes, the pixel-data offset,
 * and the DIB header whose first field is its own size. Two letters alone
 * proved nothing — any text file starting "BM" passed — so the DIB size must
 * be one of the known ones and the pixel data must start after both headers.
 * Needs 18 bytes; a shorter head is refused rather than given the benefit of
 * the doubt.
 */
function looksLikeBmp(head: Buffer): boolean {
  if (head.length < 18 || head[0] !== 0x42 || head[1] !== 0x4d) return false;
  const pixelOffset = head.readUInt32LE(10);
  const dibSize = head.readUInt32LE(14);
  return BMP_DIB_HEADER_SIZES.has(dibSize) && pixelOffset >= 14 + dibSize;
}

/**
 * MP4 / MOV / HEIF / HEIC / M4V start with an ISO-BMFF `ftyp` box: a 4-byte
 * big-endian box size, the type "ftyp", then a 4-character major brand. Only
 * checking for "ftyp" at offset 4 let `<!--ftyp-->` (or anything else with
 * those letters there) through. The size must be a plausible ftyp size — at
 * least 16 (size + type + brand + minor version), a whole number of 4-byte
 * brands, and small — and the brand must be printable ASCII.
 */
function looksLikeIsoBmff(head: Buffer): boolean {
  if (head.length < 12) return false;
  if (head[4] !== 0x66 || head[5] !== 0x74 || head[6] !== 0x79 || head[7] !== 0x70) return false;
  const boxSize = head.readUInt32BE(0);
  if (boxSize < 16 || boxSize > 512 || boxSize % 4 !== 0) return false;
  for (let i = 8; i < 12; i++) {
    if (head[i] < 0x20 || head[i] > 0x7e) return false;
  }
  return true;
}

/**
 * True when the bytes start like a raster image or a video container.
 *
 * Never matches SVG: it is text (XML) and can carry script, so it has no
 * signature here and every route using this check refuses it.
 * Pass at least IMAGE_VIDEO_HEAD_BYTES; with fewer, BMP is refused.
 */
export function looksLikeImageOrVideo(head: Buffer): boolean {
  // Image signatures
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return true;                           // JPEG
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return true;       // PNG
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return true;                           // GIF
  if (looksLikeBmp(head)) return true;                                                                 // BMP
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
      && head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return true;  // RIFF…WEBP
  // Video signatures
  if (looksLikeIsoBmff(head)) return true;                                                             // ftyp (MP4/MOV/HEIC)
  if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return true;       // MKV/WebM EBML
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46
      && head[8] === 0x41 && head[9] === 0x56 && head[10] === 0x49) return true;                       // RIFF…AVI
  return false;
}

/**
 * True when the bytes are a PDF or an Excel workbook.
 *
 * Vendor paperwork only: contracts and GST certificates arrive as PDF, price
 * lists as .xlsx (or a legacy .xls straight out of Tally). Lives here beside
 * the image/video check for the reason this file exists at all — the extension
 * and the MIME type are both client-supplied, and a second copy of a security
 * check is one copy that quietly falls behind the other.
 */
export function looksLikeDocument(head: Buffer): boolean {
  // %PDF-
  if (head.toString('latin1', 0, 5) === '%PDF-') return true;
  // XLSX is a ZIP container: PK\x03\x04. Bare "PK" would also match an empty
  // archive's PK\x05\x06, which is not a workbook.
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return true;
  // Legacy .xls is an OLE2 compound document.
  if (head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0
      && head[4] === 0xa1 && head[5] === 0xb1 && head[6] === 0x1a && head[7] === 0xe1) return true;
  return false;
}

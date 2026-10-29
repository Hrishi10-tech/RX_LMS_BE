import type { NextFunction, Request, Response } from 'express';

/**
 * Refuse requests carrying a NUL byte, before they reach Prisma.
 *
 * Postgres text cannot hold `\0`, so the driver throws, and the throw lands in
 * the catch-all 500 branch. `GET /api/inventory/%00` answered
 * "Internal server error" — and so did every other route with a string path
 * parameter, because nothing between the URL and the query stripped it.
 *
 * Found by the error log on its first day, which is the point of having one:
 * before that it was a 500 in a log nobody reads.
 *
 * A 400 is the honest answer. The request is malformed — no path, body or
 * query in this app has a legitimate reason to contain a NUL — and answering
 * 500 says "we broke", which misdirects whoever is reading the error log and
 * makes a client-side mistake look like a server fault.
 *
 * Deliberately a rejection rather than a silent strip: quietly editing input
 * means `/items/ab\0cd` would look up `/items/abcd`, which is a different
 * record from the one that was asked for.
 */
const NUL = '\u0000';

const containsNul = (value: unknown, depth = 0): boolean => {
  // Bounded: a deeply nested body should not be able to turn this guard into
  // the expensive part of the request.
  if (depth > 6 || value == null) return false;
  if (typeof value === 'string') return value.includes(NUL);
  if (Array.isArray(value)) return value.some((v) => containsNul(v, depth + 1));
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).some(
      ([k, v]) => k.includes(NUL) || containsNul(v, depth + 1),
    );
  }
  return false;
};

export function rejectNullBytes(req: Request, res: Response, next: NextFunction): void {
  // The raw URL still carries the percent-encoding, so decode before looking.
  // A malformed escape sequence makes decodeURIComponent throw, and that is
  // its own kind of bad request.
  let decodedUrl = '';
  try {
    decodedUrl = decodeURIComponent(req.originalUrl ?? req.url ?? '');
  } catch {
    res.status(400).json({
      statusCode: 400,
      message: 'That URL is not valid — it contains a malformed escape sequence.',
      data: null,
    });
    return;
  }

  if (decodedUrl.includes(NUL) || containsNul(req.body) || containsNul(req.query)) {
    res.status(400).json({
      statusCode: 400,
      message: 'That request contains a null byte, which is not a valid character here.',
      data: null,
    });
    return;
  }

  next();
}

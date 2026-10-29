import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Writes failures somewhere a person will actually look.
 *
 * Rules this follows, all learned from the way the old logging failed:
 *
 *  - **Never throw.** A logger that can break a request is worse than no
 *    logger. Every path here swallows its own errors.
 *  - **Group repeats.** One row per distinct problem with a count, so a
 *    component failing in a render loop climbs one counter instead of writing
 *    ten thousand rows and burying everything else.
 *  - **Store no payloads.** A message, a stack and a path. Request bodies and
 *    query strings are where the passwords and the personal data are, and an
 *    error log is read by whoever is on support duty, not just the person the
 *    data belongs to.
 */
@Injectable()
export class ErrorLogService {
  private readonly logger = new Logger('ErrorLog');

  // A stack trace can be enormous and nobody reads past the first few frames.
  private static readonly DETAIL_MAX = 4000;
  private static readonly MESSAGE_MAX = 500;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * What makes two failures "the same failure".
   *
   * Message plus the first stack frame plus the route. Not the full stack:
   * line numbers shift between builds, and a fingerprint that changes on
   * every deploy groups nothing. Not the path with its ids substituted in
   * either — `/indents/abc` and `/indents/def` failing the same way is one
   * problem, so numbers and uuids are flattened out.
   */
  private fingerprint(source: string, message: string, detail?: string, path?: string): string {
    const firstFrame = (detail ?? '').split('\n').find((l) => l.trim().startsWith('at ')) ?? '';
    const route = (path ?? '')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
      .replace(/\/\d+/g, '/:n');
    return createHash('sha256')
      .update([source, message.slice(0, 200), firstFrame.trim(), route].join('|'))
      .digest('hex')
      .slice(0, 32);
  }

  async record(input: {
    source: 'server' | 'client';
    message: string;
    detail?: string;
    path?: string;
    status?: number;
    userId?: string | null;
    userAgent?: string;
  }): Promise<void> {
    try {
      const message = (input.message || 'Unknown error').slice(0, ErrorLogService.MESSAGE_MAX);
      const detail = input.detail?.slice(0, ErrorLogService.DETAIL_MAX);
      const fingerprint = this.fingerprint(input.source, message, detail, input.path);

      await this.prisma.errorLog.upsert({
        where: { fingerprint },
        // A repeat bumps the count and the clock, and clears `resolvedAt`:
        // something marked fixed that happens again is not fixed.
        update: { count: { increment: 1 }, lastSeen: new Date(), resolvedAt: null },
        create: {
          fingerprint,
          source: input.source,
          message,
          detail,
          path: input.path?.slice(0, 500),
          status: input.status,
          userId: input.userId ?? null,
          userAgent: input.userAgent?.slice(0, 300),
        },
      });
    } catch (err) {
      // Deliberately swallowed. If the database is the thing that is broken,
      // trying to write a row about it would turn one failure into two.
      this.logger.warn(`could not record an error: ${(err as Error)?.message}`);
    }
  }

  /** Newest first. `onlyOpen` hides anything somebody has already dealt with. */
  async list(opts: { take?: number; onlyOpen?: boolean } = {}) {
    const take = Math.min(Math.max(opts.take ?? 50, 1), 200);
    const [items, open] = await Promise.all([
      this.prisma.errorLog.findMany({
        where: opts.onlyOpen ? { resolvedAt: null } : undefined,
        orderBy: { lastSeen: 'desc' },
        take,
        include: { user: { select: { id: true, name: true, email: true } } },
      }),
      this.prisma.errorLog.count({ where: { resolvedAt: null } }),
    ]);
    return { items, openCount: open };
  }

  async resolve(id: string) {
    return this.prisma.errorLog.update({ where: { id }, data: { resolvedAt: new Date() } });
  }
}

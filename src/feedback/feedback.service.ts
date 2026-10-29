import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaClient, FeedbackStatus } from '@prisma/client';
import { AuthenticatedUser } from '../common/interfaces';
import { CreateFeedbackDto } from './dto';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Cross-role feedback inbox.
 *
 * Submission is open to every authenticated role — any user can flag a bug,
 * suggest an improvement, or ask for help via this single endpoint. SUPER_ADMIN
 * reads + triages from `/super-admin/feedback`.
 *
 * Attachment handling: the controller's multer interceptor writes the file to
 * disk and hands us the `attachmentPath` + `attachmentMime`. The DB only
 * stores the path — the actual blob lives under `./uploads/feedback/`.
 */
@Injectable()
export class FeedbackService {
  constructor(private prisma: PrismaClient, private notifications: NotificationsService) {}

  async create(
    currentUser: AuthenticatedUser,
    dto: CreateFeedbackDto,
    attachment?: { path: string; mime: string },
  ) {
    const msg = dto.message?.trim();
    if (!msg) throw new BadRequestException('Feedback message is required.');

    const created = await this.prisma.feedback.create({
      data: {
        message: msg,
        createdById: currentUser.id,
        attachmentPath: attachment?.path ?? null,
        attachmentMime: attachment?.mime ?? null,
      },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });

    // Tell the CEO. Only the Super Admin reads feedback, and nothing said a new
    // one had arrived — it waited until someone happened to open the inbox.
    // Best-effort: the feedback is saved whether or not the notice goes out.
    try {
      const ceos = await this.prisma.user.findMany({
        where: { role: 'SUPER_ADMIN', isActive: true, deletedAt: null, id: { not: currentUser.id } },
        select: { id: true },
      });
      if (ceos.length > 0) {
        const preview = msg.length > 140 ? `${msg.slice(0, 137)}…` : msg;
        await this.notifications.createManyNotifications(
          ceos.map((c) => ({
            userId: c.id,
            type: 'INFO' as const,
            title: `New feedback from ${currentUser.name}`,
            message: preview,
            relatedEntityId: created.id,
            relatedEntityType: 'FEEDBACK',
          })),
        );
      }
    } catch {
      /* best effort */
    }
    return created;
  }

  /**
   * Super-admin inbox. Ordered newest first; supports a single `status`
   * filter for the NEW / SEEN / RESOLVED tabs on the page.
   */
  async findAll(filters: { status?: FeedbackStatus }) {
    const where: any = {};
    if (filters.status) where.status = filters.status;
    const [items, total, unreadCount] = await Promise.all([
      this.prisma.feedback.findMany({
        where,
        include: {
          createdBy: { select: { id: true, name: true, email: true, role: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 500, // hard cap — page-side paging can come later
      }),
      this.prisma.feedback.count({ where }),
      // Always return the global NEW count too so the sidebar badge stays
      // correct regardless of which tab is active.
      this.prisma.feedback.count({ where: { status: FeedbackStatus.NEW } }),
    ]);
    return { items, total, unreadCount };
  }

  async findOne(id: string) {
    const row = await this.prisma.feedback.findUnique({
      where: { id },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });
    if (!row) throw new NotFoundException('Feedback not found');
    return row;
  }

  /**
   * Super-admin triage: NEW → SEEN → RESOLVED (or any direction —
   * sometimes a SEEN row needs reopening).
   */
  async updateStatus(id: string, status: FeedbackStatus) {
    await this.findOne(id); // throw if missing
    return this.prisma.feedback.update({
      where: { id },
      data: { status },
      include: {
        createdBy: { select: { id: true, name: true, email: true, role: true } },
      },
    });
  }

  /**
   * Hard delete — super-admin only. The Restrict relation on createdById
   * means we don't worry about orphaning anything; the attachment file
   * (if any) is cleaned up by the controller after the row is gone.
   */
  async remove(id: string) {
    const existing = await this.findOne(id);
    await this.prisma.feedback.delete({ where: { id } });
    return { ok: true, attachmentPath: existing.attachmentPath };
  }
}

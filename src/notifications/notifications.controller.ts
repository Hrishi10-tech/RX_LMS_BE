import { Controller, Get, Post, Param, Query, Body, UseGuards, BadRequestException, Logger } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { JwtAuthGuard, RolesGuard } from '../common/guards';
import { Roles, CurrentUser } from '../common/decorators';
import { User, UserRole, PrismaClient } from '@prisma/client';
import { CreateNotificationDto } from './dto/create-notification.dto';
import { MarkReadByEntityDto } from './dto/mark-read-by-entity.dto';

@Controller('notifications')
@UseGuards(JwtAuthGuard, RolesGuard)
export class NotificationsController {
  private readonly logger = new Logger(NotificationsController.name);

  constructor(
    private readonly notificationsService: NotificationsService,
    private readonly prisma: PrismaClient,
  ) {}

  /**
   * One page of the caller's notifications, newest first.
   *
   * `isRead=true|false` splits the read/unread lists server-side so each can be
   * paged independently; omitting it returns both interleaved. take/skip match
   * the useServerPagination contract used across the app.
   */
  @Get()
  async getMyNotifications(
    @CurrentUser() user: User,
    @Query('isRead') isRead?: string,
    @Query('take') take?: string,
    @Query('skip') skip?: string,
  ) {
    return {
      message: 'Notifications retrieved successfully',
      data: await this.notificationsService.getUserNotifications(user, {
        isRead: isRead === 'true' ? true : isRead === 'false' ? false : undefined,
        take: take ? parseInt(take, 10) : undefined,
        skip: skip ? parseInt(skip, 10) : undefined,
      }),
    };
  }

  /**
   * Mark everything unread as read. Every authenticated role — this is the
   * caller acting on their OWN notifications, so there is nothing to authorise
   * beyond being signed in.
   */
  @Post('read-all')
  async markAllRead(@CurrentUser() user: User) {
    return this.notificationsService.markAllAsRead(user.id);
  }

  /**
   * Integer-only unread count for the bell dot + sidebar badge. Static route,
   * declared before any param route so it can't be shadowed.
   */
  @Get('unread-count')
  async getUnreadCount(@CurrentUser() user: User) {
    return {
      message: 'Unread count retrieved successfully',
      data: await this.notificationsService.getUnreadCount(user),
    };
  }

  /**
   * Manual "send notification" — used by Inventory clerks to send return
   * reminders + by admins to broadcast announcements. Locked down:
   *   - Whitelisted roles only (class-validator DTO already validates shape).
   *   - Target user must exist + not be soft-deleted.
   *   - Audit-logged with the sender's id so abuse is traceable.
   */
  @Post()
  @Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.INVENTORY)
  async createNotification(
    @CurrentUser() sender: User,
    @Body() body: CreateNotificationDto,
  ) {
    // Reject self-targeting + verify target user exists. Without this, an
    // attacker could spray notifications at fabricated UUIDs to probe
    // for valid ids by timing or trigger downstream noise.
    if (body.userId === sender.id) {
      throw new BadRequestException('Cannot send a notification to yourself.');
    }
    const target = await this.prisma.user.findUnique({
      where: { id: body.userId },
      select: { id: true, deletedAt: true },
    });
    if (!target || target.deletedAt) {
      throw new BadRequestException('Target user not found.');
    }

    // Audit trail — who sent what to whom. The logger lands in the
    // request-logger sink; security review can grep for this prefix.
    this.logger.log(
      `[notif-audit] sender=${sender.id} target=${body.userId} type=${body.type} title="${body.title}"`,
    );

    return {
      message: 'Notification sent',
      data: await this.notificationsService.createNotification({
        userId: body.userId,
        type: body.type,
        title: body.title,
        message: body.message,
        relatedEntityId: body.relatedEntityId,
        relatedEntityType: body.relatedEntityType,
      }),
    };
  }

  /**
   * Bulk "I've handled this entity" dismissal. Marks every unread notification
   * the caller has for one related entity (indent / inventory item / …) read at
   * once — fired when a user raises the component request a claim notification
   * prompted, so the whole cluster of duplicate + sibling-typed cards clears
   * together. Static route declared before `:id/read` so it never gets caught
   * by the param route.
   */
  @Post('read-by-entity')
  async markReadByEntity(
    @CurrentUser() user: User,
    @Body() body: MarkReadByEntityDto,
  ) {
    return {
      message: 'Notifications marked as read',
      data: await this.notificationsService.markReadByEntity(
        user.id,
        body.relatedEntityId,
        body.relatedEntityType,
      ),
    };
  }

  @Post(':id/read')
  async markAsRead(@CurrentUser() user: User, @Param('id') id: string) {
    if (id.startsWith('sys-')) {
      return { message: 'System alerts cannot be manually dismissed. They resolve automatically when the underlying issue is fixed.' };
    }
    return {
      message: 'Notification marked as read',
      data: await this.notificationsService.markAsRead(user.id, id),
    };
  }
}

import { dedupeNotificationRows } from './notification-dedupe.util';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaClient, NotificationType } from '@prisma/client';
import { CommunicationGateway } from '../communication/gateway';
import { PushService } from '../push/push.service';

type NotificationRow = {
  userId: string;
  type: NotificationType;
  title: string;
  message: string;
  relatedEntityId?: string;
  relatedEntityType?: string;
};

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly gateway: CommunicationGateway,
    // PushModule is @Global and PushService depends only on Prisma, so this
    // adds no cycle even though NotificationsModule already imports
    // CommunicationModule for the gateway.
    private readonly push: PushService,
  ) {}

  /**
   * Best-effort live push of a just-created notification to the recipient's
   * open sockets, over the communication gateway's per-user room. The client
   * turns this into (a) an instant unread-badge refresh and (b) an OS-level
   * desktop popup — so a user (notably Procurement) sees new activity even
   * when the LMS tab is in the background, instead of waiting for the next
   * focus poll. Carries the title/message so the popup is meaningful without a
   * refetch. Never throws — a socket hiccup must not fail the caller's
   * already-committed work (emitToUsers itself also swallows per-emit errors).
   *
   * The emit is deferred to the next tick (setImmediate), so in the normal case
   * it fires AFTER the caller's transaction has committed — the client never
   * refetches ahead of the row landing. (A transaction that rolls back AFTER
   * creating notifications is structurally near-impossible here: notification
   * fan-out is the last step of these transactions, so a phantom popup is a
   * best-effort edge, not a practical concern.)
   */
  private notificationPayload(row: NotificationRow) {
    return {
      type: row.type,
      title: row.title,
      message: row.message,
      relatedEntityId: row.relatedEntityId,
      relatedEntityType: row.relatedEntityType,
    };
  }

  /**
   * String-only `data` for the phone app's FCM message. Null/empty fields are
   * omitted (FCM rejects non-string values). The Notification model has no
   * metadata column, so there is no `metadata` key today.
   */
  static fcmData(
    row: { type?: string | null; relatedEntityType?: string | null; relatedEntityId?: string | null },
    notificationId?: string,
  ): Record<string, string> {
    const data: Record<string, string> = {};
    if (notificationId) data.notificationId = notificationId;
    if (row.type) data.type = String(row.type);
    if (row.relatedEntityType) data.relatedEntityType = row.relatedEntityType;
    if (row.relatedEntityId) data.relatedEntityId = row.relatedEntityId;
    return data;
  }

  private pushLive(row: NotificationRow, notificationId?: string) {
    const payload = { type: 'notification:new', notification: this.notificationPayload(row) };
    // Deferred to the next tick so the emit lands after the caller's transaction commits.
    setImmediate(() => {
      try {
        this.gateway.emitToUsers([row.userId], payload);
      } catch {
        // best-effort — never let a realtime push break notification creation
      }
      // Web Push in parallel: the socket only reaches an OPEN tab, this reaches
      // a closed browser. Both carry the same `tag`, so when a tab happens to be
      // open the two banners collapse into one instead of double-notifying.
      void this.push.sendToUsers([row.userId], {
        ...this.webPushPayload(row),
        data: NotificationsService.fcmData(row, notificationId),
      });
    });
  }

  /** Shape the service worker expects (see frontend public/sw.js). */
  private webPushPayload(row: NotificationRow) {
    return {
      title: row.title,
      body: row.message,
      tag: row.relatedEntityId
        ? `${row.relatedEntityType || 'entity'}:${row.relatedEntityId}`
        : undefined,
      url: NotificationsService.openUrl(row),
    };
  }

  /**
   * Where clicking the desktop alert goes. The page it points at picks the
   * right screen for the person's role (frontend OpenNotificationPage) — the
   * same record opens a different page for a requester, an admin or Finance.
   * Without it a click only focused whatever tab was open, or opened `/`.
   */
  static openUrl(row: { type?: string | null; relatedEntityType?: string | null; relatedEntityId?: string | null }): string | undefined {
    if (!row.relatedEntityId || !row.relatedEntityType) return undefined;
    const q = new URLSearchParams({ type: row.relatedEntityType, id: row.relatedEntityId, nt: row.type ?? '' });
    return `/open-notification?${q.toString()}`;
  }

  /**
   * Batched push for a fan-out: group recipients by identical payload and emit
   * ONCE per distinct payload (via the gateway's single multi-room broadcast),
   * instead of one emit per recipient. In the common case every row of a
   * fan-out shares the same title/message, so a 200-recipient notification
   * becomes a single socket publish. Correct even when rows differ (rare —
   * per-recipient personalised text): each distinct payload gets its own emit.
   */
  private pushLiveMany(rows: NotificationRow[]) {
    if (rows.length === 0) return;
    const groups = new Map<string, { ids: string[]; payload: ReturnType<NotificationsService['notificationPayload']> }>();
    for (const row of rows) {
      const key = JSON.stringify([row.type, row.title, row.message, row.relatedEntityId ?? '', row.relatedEntityType ?? '']);
      let g = groups.get(key);
      if (!g) { g = { ids: [], payload: this.notificationPayload(row) }; groups.set(key, g); }
      g.ids.push(row.userId);
    }
    // Deferred to the next tick so the emits land after the caller's transaction commits.
    setImmediate(() => {
      try {
        for (const g of groups.values()) {
          this.gateway.emitToUsers(g.ids, { type: 'notification:new', notification: g.payload });
        }
      } catch {
        // best-effort — never let a realtime push break notification creation
      }
      // Same grouping reused for Web Push — one send per distinct payload
      // rather than one per recipient.
      for (const g of groups.values()) {
        void this.push.sendToUsers(g.ids, {
          title: g.payload.title,
          body: g.payload.message,
          tag: g.payload.relatedEntityId
            ? `${g.payload.relatedEntityType || 'entity'}:${g.payload.relatedEntityId}`
            : undefined,
          url: NotificationsService.openUrl(g.payload as any),
          // No notificationId here: createMany returns no row ids.
          data: NotificationsService.fcmData(g.payload),
        });
      }
    });
  }

  /**
   * Create a notification, but skip silently if the recipient no longer
   * exists. Previously, fan-outs that included a hard-deleted user blew up
   * the FK insert mid-transaction — rolling back legitimate work — or, in
   * non-transactional fan-outs, surfaced an unhelpful 500 to the caller.
   * This guard makes notifications best-effort: we'll never let a stale
   * recipient kill a real workflow.
   */
  async createNotification(
    data: {
      userId: string;
      type: NotificationType;
      title: string;
      message: string;
      relatedEntityId?: string;
      relatedEntityType?: string;
    },
    tx?: any
  ) {
    const client = tx || this.prisma;
    if (!data.userId) return null;
    const recipient = await client.user.findUnique({
      where: { id: data.userId },
      select: { id: true },
    });
    if (!recipient) {
      this.logger.debug(`Skipping notification for missing user ${data.userId} (${data.title})`);
      return null;
    }
    const created = await client.notification.create({ data });
    this.pushLive(data, created?.id);
    return created;
  }

  /**
   * Batch sibling of createNotification for fan-outs (BOM routed, indent
   * approved, etc.). Instead of running an existence-check + insert per
   * recipient — 2 queries × N recipients — this does ONE findMany to drop
   * recipients who were hard-deleted mid-flight, then ONE createMany. Same
   * best-effort contract: a stale recipient never kills the caller's
   * workflow. userIds are de-duped defensively so a recipient set built from
   * overlapping sources (managers ∩ admins, etc.) never double-notifies.
   */
  async createManyNotifications(
    rows: {
      userId: string;
      type: NotificationType;
      title: string;
      message: string;
      relatedEntityId?: string;
      relatedEntityType?: string;
    }[],
    tx?: any
  ) {
    const client = tx || this.prisma;
    const ids = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
    if (ids.length === 0) return { count: 0 };
    const live = await client.user.findMany({
      where: { id: { in: ids } },
      select: { id: true },
    });
    const liveIds = new Set<string>(live.map((u: { id: string }) => u.id));
    // One row per recipient per thing it is about — see dedupeNotificationRows.
    const data = dedupeNotificationRows(rows, liveIds);
    const skipped = rows.length - data.length;
    if (skipped > 0) {
      this.logger.debug(`Skipping ${skipped} duplicate/missing-recipient notification(s)`);
    }
    if (data.length === 0) return { count: 0 };
    const result = await client.notification.createMany({ data });
    // Batched live push — one socket publish per distinct payload, not per row.
    this.pushLiveMany(data);
    return result;
  }

  /** Rows per page, and the ceiling a caller can ask for in one request. */
  private static readonly PAGE_SIZE = 10;
  private static readonly MAX_PAGE_SIZE = 100;

  /**
   * One page of a user's notifications, newest first.
   *
   * Previously a hard `take: 200` with no way to ask for anything older, so
   * once an account passed 200 notifications the rest sat in the database
   * permanently unreachable — the same ceiling chat had before it got a cursor,
   * and it also emptied the History tab for anyone with 200 unread (the page
   * split those 200 into unread + read client-side, so a full unread page left
   * nothing for History).
   *
   * `isRead` splits the two lists SERVER-side now, which is what makes each one
   * independently pageable. Returns the `{ items, total }` envelope the shared
   * useServerPagination hook expects.
   */
  async getUserNotifications(
    user: any,
    opts: { isRead?: boolean; take?: number; skip?: number } = {},
  ) {
    const take = Math.min(
      Math.max(opts.take ?? NotificationsService.PAGE_SIZE, 1),
      NotificationsService.MAX_PAGE_SIZE,
    );
    const skip = Math.max(opts.skip ?? 0, 0);
    const where = {
      userId: user.id,
      ...(opts.isRead === undefined ? {} : { isRead: opts.isRead }),
    };
    // Both hit @@index([userId, isRead, createdAt desc]).
    const [items, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      this.prisma.notification.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Mark every unread notification for this user as read.
   *
   * Scoped to the caller's own rows by construction — there is no id or user
   * parameter to get wrong. Returns the count so the UI can say what happened
   * rather than just silently emptying the list.
   */
  async markAllAsRead(userId: string) {
    const res = await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
    return { updated: res.count };
  }

  // Integer-only unread count for the TopBar bell dot + sidebar badge. Cheaper
  // than shipping the full list to count client-side.
  async getUnreadCount(user: { id: string }) {
    return this.prisma.notification.count({
      where: { userId: user.id, isRead: false },
    });
  }

  async markAsRead(callerId: string, id: string) {
    // Conditional updateMany so a user can only mark their own notifications.
    // Returns count=0 silently if someone tries to mark another user's read.
    const result = await this.prisma.notification.updateMany({
      where: { id, userId: callerId },
      data: { isRead: true },
    });
    return { id, updated: result.count };
  }

  /**
   * Mark ALL of the caller's unread notifications for a single related entity
   * as read, in one query. Used when a user acts on the thing a notification
   * was about — e.g. raising the component request that an "indent received —
   * claim your share" card prompted. Clearing by entity (not by the one card
   * they happened to click) sweeps up duplicates + sibling-typed cards for the
   * same indent/item, so the requester's unread pile actually shrinks as they
   * work through their claims instead of leaving a trail of stale "go claim it"
   * notifications behind.
   *
   * Scoped to the caller (userId) so a user can only clear their own, and to
   * isRead:false so the count reflects real work done. relatedEntityId is a
   * globally-unique id, so keying on it alone can't touch another entity's
   * notifications; the optional type filter is there for callers that want to
   * be extra-surgical.
   */
  async markReadByEntity(
    callerId: string,
    relatedEntityId: string,
    relatedEntityType?: string,
  ) {
    const result = await this.prisma.notification.updateMany({
      where: {
        userId: callerId,
        relatedEntityId,
        isRead: false,
        ...(relatedEntityType ? { relatedEntityType } : {}),
      },
      data: { isRead: true },
    });
    return { relatedEntityId, updated: result.count };
  }
}

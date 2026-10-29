import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { ConversationType, MessageStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { PresenceService } from './presence.service';
import { SAFE_USER_SELECT } from '../common/utils/safe-user-select.util';
import { ASSIGNABLE_USER } from '../common/utils/assignable-user.util';
import { CONVERSATION_MEMBER_ROLES, conversationEditRefusal, isConversationMemberRole } from './conversation-permissions.util';

/**
 * Decide whether a DIRECT-conversation existence lookup is a genuine match.
 *
 * The lookup in createConversation filters with `AND: members.map(some(userId))`,
 * which only proves every target user is *among* the conversation's members — never
 * that they are the *only* members. So a superset conversation (a GROUP mis-typed
 * as DIRECT, or stale over-membered data) would satisfy that filter and be returned
 * in place of the real 1:1. Guard on the exact member count to reject supersets.
 *
 * Free function (not a method) so it is unit-testable without a database.
 */
export function isExactMemberMatch<T extends { members: unknown[] }>(
  existing: T | null | undefined,
  expectedMemberCount: number,
): existing is T {
  return !!existing && existing.members.length === expectedMemberCount;
}

@Injectable()
export class CommunicationService {
  constructor(
    private prisma: PrismaService,
    // Same module, and PresenceService depends only on RoomStore — so this adds
    // no cycle. Deliberately NOT injecting NotificationsService: that lives in a
    // module which imports THIS one for the gateway, and depending back on it
    // would create exactly the cycle its module comment says doesn't exist.
    // Offline recipients need no live socket push anyway, so the notification
    // row is written directly below.
    private presence: PresenceService,
  ) {}

  /** Throw if userId is not a member of conversationId. */
  private async assertConversationMember(conversationId: string, userId: string) {
    const member = await this.prisma.conversationMember.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { userId: true },
    });
    if (!member) throw new ForbiddenException('You are not a member of this conversation.');
  }

  /** Throw if userId is not a member of the conversation containing messageId. Returns the resolved conversationId. */
  private async assertMessageAccess(messageId: string, userId: string): Promise<string> {
    const msg = await this.prisma.message.findUnique({
      where: { id: messageId },
      select: { conversationId: true },
    });
    if (!msg) throw new NotFoundException('Message not found');
    await this.assertConversationMember(msg.conversationId, userId);
    return msg.conversationId;
  }

  /** Member ids of a conversation — used to fan a message out over sockets. */
  async getConversationMemberIds(conversationId: string): Promise<string[]> {
    const members = await this.prisma.conversationMember.findMany({
      where: { conversationId },
      select: { userId: true },
    });
    return members.map((m) => m.userId);
  }

  async getUsers() {
    // Earlier version pinned this to a hardcoded list of seed-data emails
    // (superadmin@example.com, manager@example.com, ...). Customers on
    // real deployments saw an empty user picker because their actual users
    // have real emails. The user picker for "start a chat" needs every
    // non-soft-deleted user — same shape as /users/directory.
    return this.prisma.user.findMany({
      // Deactivated accounts are excluded: they cannot sign in, so offering one
      // in the "start a chat" picker just lets you message someone who will
      // never read it. users/directory already filtered these; this picker
      // didn't, which is the gap.
      where: ASSIGNABLE_USER,
      // Trimmed projection: the chat picker renders only the name, role and a
      // department label, so shipping the whole department row (and its
      // timestamps) per user was wasted bytes on every Connect page load.
      select: {
        id: true, name: true, email: true, role: true, isOnline: true,
        department: { select: { id: true, name: true } },
      },
      orderBy: { name: 'asc' },
    });
  }

  // The frontend speaks lowercase conversation types ('direct' / 'group')
  // everywhere it reads `conv.type`, while Prisma stores the uppercase enum.
  // Lowercase `type` on every conversation shape we hand back to a client so
  // the two sides agree. Internal comparisons still use the raw enum.
  private toClientConversation<T extends { type?: any } | null>(c: T): T {
    if (c && typeof (c as any).type === 'string') {
      return { ...(c as any), type: (c as any).type.toLowerCase() };
    }
    return c;
  }

  async getConversations(userId: string) {
    const convs = await this.prisma.conversation.findMany({
      where: { members: { some: { userId } } },
      include: {
          members: { include: { user: { select: SAFE_USER_SELECT } } },
          messages: {
              take: 1,
              orderBy: { createdAt: 'desc' },
              include: { sender: { select: { id: true, name: true } } }
          }
      },
      orderBy: { updatedAt: 'desc' }
    });
    const visible = convs.filter(
      (c) => c.type === ConversationType.GROUP || c.members.length === 2,
    );
    if (visible.length === 0) return [];

    // Unread = messages in this conversation newer than MY lastReadAt, from
    // someone other than me. Computed as ONE grouped count across every
    // conversation rather than a query per row — the sidebar renders all of
    // them on each load, so per-row queries would scale with conversation count.
    //
    // The badge was previously read from a `unreadCount` field nothing ever
    // populated, so it never appeared and you could not tell which chat had
    // something new in it.
    const myMemberships = new Map(
      visible.flatMap((c) =>
        c.members
          .filter((m: any) => m.userId === userId)
          .map((m: any) => [c.id, m.lastReadAt as Date]),
      ),
    );
    const grouped = await this.prisma.message.groupBy({
      by: ['conversationId'],
      where: {
        conversationId: { in: visible.map((c) => c.id) },
        senderId: { not: userId },
        OR: [...myMemberships.entries()].map(([conversationId, lastReadAt]) => ({
          conversationId,
          createdAt: { gt: lastReadAt },
        })),
      },
      _count: { _all: true },
    });
    const unreadByConv = new Map(grouped.map((g) => [g.conversationId, g._count._all]));

    return visible.map((c) => ({
      ...this.toClientConversation(c),
      unreadCount: unreadByConv.get(c.id) ?? 0,
    }));
  }

  /**
   * Total unread messages across every conversation this user can see, plus
   * how many conversations they are spread over.
   *
   * Exists so the sidebar can badge Connect without loading the whole
   * conversation list on every page. listConversations() already computes the
   * same figure per conversation; this is the cheap summary of it, and both
   * read the member's lastReadAt the same way so the two cannot disagree.
   */
  async unreadMessageCount(userId: string): Promise<{ total: number; conversations: number }> {
    const memberships = await this.prisma.conversationMember.findMany({
      where: { userId },
      select: { conversationId: true, lastReadAt: true },
    });
    if (memberships.length === 0) return { total: 0, conversations: 0 };

    const grouped = await this.prisma.message.groupBy({
      by: ['conversationId'],
      where: {
        // Own messages are never unread, and a deleted conversation's rows
        // should not keep a badge alive.
        senderId: { not: userId },
        OR: memberships.map((m) => ({
          conversationId: m.conversationId,
          createdAt: { gt: m.lastReadAt },
        })),
      },
      _count: { _all: true },
    });

    return {
      total: grouped.reduce((n, g) => n + g._count._all, 0),
      conversations: grouped.length,
    };
  }

  // Cap on how many messages one conversation load returns. Bounds the query
  // that was previously unbounded (whole-thread findMany + sort on every open).
  // We fetch the MOST RECENT window (desc + take) then reverse to chronological
  // for display — a chat only ever renders the tail, and 500 is far beyond any
  // real single-view scrollback. Older messages remain in the DB (exports /
  // future "load older" can page further back); nothing is deleted.
  private static readonly MESSAGE_PAGE_LIMIT = 500;
  private static readonly STARRED_LIMIT = 200;

  /**
   * Most recent page of a conversation, oldest→newest.
   *
   * `before` takes a message id and returns the page immediately PRECEDING it,
   * so a client can walk backwards through history. Without it the 500-message
   * window was a hard ceiling: older messages stayed in the database but were
   * unreachable from the UI, which looked like silent data loss on any
   * long-running conversation.
   */
  async getMessages(conversationId: string, userId: string, before?: string) {
    await this.assertConversationMember(conversationId, userId);

    let cursor: Date | undefined;
    if (before) {
      const anchor = await this.prisma.message.findFirst({
        where: { id: before, conversationId },
        select: { createdAt: true },
      });
      // An unknown/foreign anchor must not silently return the newest page as
      // if it were older history — that would loop the client forever.
      if (!anchor) throw new NotFoundException('That message is not in this conversation.');
      cursor = anchor.createdAt;
    }

    const rows = await this.prisma.message.findMany({
      where: { conversationId, ...(cursor ? { createdAt: { lt: cursor } } : {}) },
      orderBy: { createdAt: 'desc' },
      take: CommunicationService.MESSAGE_PAGE_LIMIT,
      include: {
          sender: { select: { id: true, name: true, role: true } },
          conversation: { select: { type: true, name: true } }
      }
    });

    // Read receipts are DERIVED from the members' read markers, not stored per
    // message. Storing a status would mean writing N rows every time someone
    // opens a chat; deriving it is one small query and cannot drift.
    //
    // The stored `status` column only ever held SENT — nothing advanced it — so
    // every message showed a single grey tick forever. The value below replaces
    // it, and is lowercase because that is what the UI compares against
    // ('sent' | 'delivered' | 'read'); the enum is uppercase, so returning the
    // raw column could never have matched even once it was populated.
    const others = await this.prisma.conversationMember.findMany({
      where: { conversationId, userId: { not: userId } },
      select: { lastReadAt: true },
    });
    // "Read" means EVERY other member has opened the chat since it was sent, so
    // a group message only ticks once the whole group has seen it.
    const oldestOtherRead = others.length
      ? others.reduce((min, m) => (m.lastReadAt < min ? m.lastReadAt : min), others[0].lastReadAt)
      : null;

    // Back to chronological (oldest→newest) for the message list.
    return rows.reverse().map((m) => ({
      ...this.lowercaseNestedConvType(m),
      status: this.deriveMessageStatus(m.senderId, m.createdAt, userId, oldestOtherRead),
    }));
  }

  /**
   * 'read'      — every other member opened the chat after this was sent
   * 'delivered' — someone else is in the conversation to receive it
   * 'sent'      — nobody else is there yet (a group of one)
   * Only meaningful on your OWN messages; the UI renders ticks for those only.
   */
  private deriveMessageStatus(
    senderId: string,
    createdAt: Date,
    viewerId: string,
    oldestOtherRead: Date | null,
  ): 'sent' | 'delivered' | 'read' {
    if (senderId !== viewerId) return 'read';
    if (!oldestOtherRead) return 'sent';
    return oldestOtherRead > createdAt ? 'read' : 'delivered';
  }

  // Lowercase the nested conversation.type on a message row (client contract).
  private lowercaseNestedConvType<T extends { conversation?: any }>(m: T): T {
    if (m?.conversation && typeof m.conversation.type === 'string') {
      return { ...m, conversation: { ...m.conversation, type: m.conversation.type.toLowerCase() } };
    }
    return m;
  }

  async getStarredMessages(userId: string) {
    const rows = await this.prisma.message.findMany({
        where: { starredBy: { has: userId } },
        orderBy: { createdAt: 'desc' },
        take: CommunicationService.STARRED_LIMIT,
        include: {
            sender: { select: { id: true, name: true } },
            conversation: { select: { name: true, type: true } }
        }
    });
    return rows.map(m => this.lowercaseNestedConvType(m));
  }

  // Cap message text to ~10k chars. Above that the body-parser eventually
  // bails with a 500 anyway; this gives a clean 400 with a useful message
  // and protects the DB column from accidentally-huge pastes.
  private static readonly MESSAGE_TEXT_CAP = 10_000;

  async createMessage(senderId: string, payload: { conversationId: string; text: string }) {
    // Membership check. Without this, USER1 could `POST
    // /messaging/conversations/<any-id>/messages` and inject text into
    // ANY conversation they know the id of — confirmed live. The HTTP
    // controller + the socket SendMessage handler both route here, so
    // gating at the service closes both surfaces in one place.
    await this.assertConversationMember(payload.conversationId, senderId);

    // Text validation. Empty / whitespace-only messages used to be
    // accepted, producing silent rows the recipient couldn't see in
    // any meaningful way. Massive payloads (~5MB) crashed the body
    // parser with a 500.
    const text = String(payload.text ?? '').trim();
    if (!text) {
      throw new BadRequestException('Message text cannot be empty.');
    }
    if (text.length > CommunicationService.MESSAGE_TEXT_CAP) {
      throw new BadRequestException(
        `Message exceeds ${CommunicationService.MESSAGE_TEXT_CAP.toLocaleString()} character limit.`,
      );
    }

    const msg = await this.prisma.message.create({
      data: {
        senderId,
        conversationId: payload.conversationId,
        text,
        status: MessageStatus.SENT
      },
      include: { sender: { select: { id: true, name: true, role: true } } }
    });

    await this.prisma.conversation.update({
        where: { id: payload.conversationId },
        data: { updatedAt: new Date(), lastMessage: text }
    });

    // A message used to reach its recipients ONLY over the live socket, so
    // anyone who wasn't connected at that instant never learned about it at
    // all — no notification, no badge, nothing on next sign-in. Give the
    // offline members something to come back to.
    await this.notifyOfflineMembers(payload.conversationId, senderId, msg.sender?.name || 'Someone', text);

    return msg;
  }

  /**
   * Leave a notification for conversation members who are not currently
   * connected, so a message sent while they're away is still waiting when they
   * return.
   *
   * Deduped per conversation: if the member already has an UNREAD notification
   * for this conversation, no second row is written. Otherwise a chatty thread
   * would mint one notification per message and bury everything else in the
   * bell. Reading it clears the way for the next one.
   *
   * Written straight to Prisma rather than through NotificationsService — see
   * the constructor note. The recipient is offline by definition, so the live
   * push that NotificationsService adds would have nowhere to go.
   *
   * Best-effort: an already-saved message must never fail because of this.
   */
  private async notifyOfflineMembers(
    conversationId: string,
    senderId: string,
    senderName: string,
    text: string,
  ): Promise<void> {
    try {
      const memberIds = await this.getConversationMemberIds(conversationId);
      // isConnected() is per-process. On the multi-replica (Redis) profile a
      // member attached to another replica reads as offline here, so they may
      // get a notification for a message they already saw live — a duplicate
      // badge, never a missed message. That's the right way round to be wrong.
      const offline = memberIds.filter(
        (id) => id !== senderId && !this.presence.isConnected(id),
      );
      if (offline.length === 0) return;

      const alreadyPending = await this.prisma.notification.findMany({
        where: {
          userId: { in: offline },
          relatedEntityId: conversationId,
          relatedEntityType: 'CONVERSATION',
          isRead: false,
        },
        select: { userId: true },
      });
      const pending = new Set(alreadyPending.map((n) => n.userId));
      const toNotify = offline.filter((id) => !pending.has(id));
      if (toNotify.length === 0) return;

      const preview = text.length > 120 ? `${text.slice(0, 117)}...` : text;
      await this.prisma.notification.createMany({
        data: toNotify.map((userId) => ({
          userId,
          type: 'INFO' as const,
          title: `New message from ${senderName}`,
          message: preview,
          relatedEntityId: conversationId,
          relatedEntityType: 'CONVERSATION',
        })),
      });
    } catch (e) {
      console.error('[CommunicationService.notifyOfflineMembers] failed:', e);
    }
  }

  async createConversation(creatorId: string, memberIds: string[], type: ConversationType = ConversationType.DIRECT, name?: string) {
      // Reject conversations that cannot be talked in. The DTO caps memberIds at
      // 500 but set no floor and left `name` optional, so `{memberIds: [], type:
      // 'group'}` created a nameless group whose only member was its creator, and
      // `{memberIds: [], type: 'direct'}` created a 1:1 chat with nobody. Both
      // landed in the sidebar as blank, unusable rows that could not be
      // meaningfully deleted by the other party (there wasn't one). The New Group
      // modal already disables its button unless a name and at least one member
      // are set, so nothing legitimate is being turned away here — this closes the
      // gap for the socket path, a client retry, and direct API use, which had no
      // check at all.
      const others = Array.from(new Set(memberIds.filter((id) => id && id !== creatorId)));
      if (others.length === 0) {
          throw new BadRequestException(
              type === ConversationType.GROUP
                  ? 'A group needs at least one other member.'
                  : 'Pick someone to start a chat with.',
          );
      }
      // A DIRECT conversation is 1:1 by definition, and the dedup lookup below
      // relies on that: it matches on exact member count, so a three-person
      // "direct" row would never be found again and would silently fork a new
      // conversation on every open. Anything multi-party has to be a GROUP.
      if (type === ConversationType.DIRECT && others.length > 1) {
          throw new BadRequestException('A direct chat is between two people — create a group instead.');
      }
      if (type === ConversationType.GROUP && !name?.trim()) {
          throw new BadRequestException('A group needs a name.');
      }

      const allMembers = Array.from(new Set([creatorId, ...memberIds]));

      // Check if direct already exists
      if (type === ConversationType.DIRECT) {
          const existing = await this.prisma.conversation.findFirst({
              where: {
                  type: ConversationType.DIRECT,
                  AND: allMembers.map(id => ({
                      members: { some: { userId: id } }
                  }))
              },
              include: { members: { include: { user: { select: SAFE_USER_SELECT } } } }
          });
          if (isExactMemberMatch(existing, allMembers.length)) return this.toClientConversation(existing);
      }

      const conv = await this.prisma.conversation.create({
          data: {
              type,
              name: type === ConversationType.GROUP ? name!.trim() : null,
              creatorId,
              members: {
                  create: allMembers.map(id => ({ 
                      userId: id,
                      role: id === creatorId ? 'ADMIN' : 'MEMBER'
                  }))
              }
          },
          include: { members: { include: { user: { select: SAFE_USER_SELECT } } } }
      });
      return this.toClientConversation(conv);
  }

  async updateConversation(id: string, userId: string, data: { name?: string, profilePicture?: string }) {
      const conv = await this.prisma.conversation.findFirst({
          where: { id, members: { some: { userId } } },
          include: { members: { where: { userId }, select: { role: true } } },
      });
      if (!conv) throw new ForbiddenException('Unauthorized or missing conversation');
      // Any member used to be able to rename or re-photo a group for everyone
      // in it — or "rename" a direct chat. See conversationEditRefusal.
      const requestorUser = await this.prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
      const refusal = conversationEditRefusal({
          conversationType: conv.type,
          memberRole: conv.members[0]?.role,
          userRole: requestorUser?.role,
      });
      if (refusal) throw new ForbiddenException(refusal);
      
      const updated = await this.prisma.conversation.update({
          where: { id },
          data: {
              ...(data.name && { name: data.name }),
              ...(data.profilePicture && { description: data.profilePicture })
          }
      });
      // Lowercase `type` like every other conversation we hand back, so this
      // endpoint honours the client contract even though the FE currently
      // re-fetches after an update.
      return this.toClientConversation(updated);
  }

  async deleteConversation(id: string, userId: string) {
      const conv = await this.prisma.conversation.findUnique({
          where: { id },
          include: { members: true }
      });
      if (!conv) throw new NotFoundException('Conversation not found');
      
      const isMember = conv.members.find(m => m.userId === userId);
      if (!isMember) throw new ForbiddenException('Unauthorized');

      // Direct (1:1) chats stay flexible — either participant may delete the
      // thread. But deleting a GROUP is destructive for everyone in it, so
      // restrict that to the group creator or a conversation admin. Previously
      // ANY member could delete a whole group for all members (griefing vector).
      if (conv.type === ConversationType.GROUP) {
        const isOwnerOrAdmin = conv.creatorId === userId || isMember.role === 'ADMIN';
        if (!isOwnerOrAdmin) {
          throw new ForbiddenException('Only the group creator or an admin can delete this group.');
        }
      }

      return this.prisma.conversation.delete({ where: { id } });
  }

  async addMember(conversationId: string, requestorId: string, newMemberId: string) {
      const conv = await this.prisma.conversation.findUnique({
          where: { id: conversationId },
          include: { members: true }
      });
      if (!conv || conv.type !== ConversationType.GROUP) throw new BadRequestException('Invalid group');

      const requestorUser = await this.prisma.user.findUnique({ where: { id: requestorId }});
      const requestorMember = conv.members.find(m => m.userId === requestorId);
      
      if (requestorUser?.role !== 'SUPER_ADMIN' && requestorMember?.role !== 'ADMIN') {
          throw new ForbiddenException('Unauthorized');
      }

      const existing = conv.members.find(m => m.userId === newMemberId);
      if (existing) return { success: true };

      // The new member was never validated at all — any id that satisfied the
      // FK went in, including a deactivated account that can't sign in to read
      // the group.
      const target = await this.prisma.user.findFirst({
          where: { id: newMemberId, ...ASSIGNABLE_USER },
          select: { id: true },
      });
      if (!target) {
          throw new BadRequestException('That user no longer exists or their account is deactivated.');
      }

      await this.prisma.conversationMember.create({
          data: { conversationId, userId: newMemberId, role: 'MEMBER' }
      });
      return { success: true };
  }

  async removeMember(conversationId: string, requestorId: string, targetUserId: string) {
      const conv = await this.prisma.conversation.findUnique({
          where: { id: conversationId },
          include: { members: true }
      });
      if (!conv || conv.type !== ConversationType.GROUP) throw new BadRequestException('Invalid group');

      const requestorUser = await this.prisma.user.findUnique({ where: { id: requestorId }});
      const requestorMember = conv.members.find(m => m.userId === requestorId);
      
      if (requestorUser?.role !== 'SUPER_ADMIN' && requestorMember?.role !== 'ADMIN') {
          // If the user is removing themselves, let them
          if (requestorId !== targetUserId) {
              throw new ForbiddenException('Unauthorized');
          }
      }

      // Same as above: removing someone who is already gone must be a clean
      // 404, not a P2025 500.
      if (!conv.members.some(m => m.userId === targetUserId)) {
          throw new NotFoundException('That user is not a member of this group.');
      }

      await this.prisma.conversationMember.delete({
          where: { conversationId_userId: { conversationId, userId: targetUserId } }
      });
      // Returns the removed user id so the controller can broadcast a
      // `conversation:removed` socket event to that user's open clients —
      // their browser then evicts the cached conversation locally instead of
      // continuing to show stale history.
      return { success: true, removedUserId: targetUserId, conversationId };
  }

  async setMemberRole(conversationId: string, requestorId: string, targetUserId: string, role: string) {
      const conv = await this.prisma.conversation.findUnique({
          where: { id: conversationId },
          include: { members: true }
      });
      if (!conv || conv.type !== ConversationType.GROUP) throw new BadRequestException('Invalid group');

      const requestorUser = await this.prisma.user.findUnique({ where: { id: requestorId }});
      const requestorMember = conv.members.find(m => m.userId === requestorId);
      
      if (requestorUser?.role !== 'SUPER_ADMIN' && requestorMember?.role !== 'ADMIN') {
          throw new ForbiddenException('Unauthorized');
      }

      // The requestor is authorised, but the TARGET may not be in the group
      // (already removed, or never a member). Without this, Prisma's P2025
      // surfaced as a 500 rather than a clean 404.
      if (!conv.members.some(m => m.userId === targetUserId)) {
          throw new NotFoundException('That user is not a member of this group.');
      }

      // The column is a free String, so whatever arrived was stored — a role
      // like "OWNER" that no admin check recognises. Only the known values.
      if (!isConversationMemberRole(role)) {
          throw new BadRequestException(`role must be one of: ${CONVERSATION_MEMBER_ROLES.join(', ')}.`);
      }

      await this.prisma.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId: targetUserId } },
          data: { role }
      });
      return { success: true };
  }

  async setConversationPinned(conversationId: string, userId: string, isPinned: boolean) {
      // Membership check. This was the ONLY conversation write with no auth
      // check at all: a non-member hit `conversationMember.update` on a row
      // that doesn't exist, so Prisma threw P2025 and the caller got a bare
      // 500 instead of a 403. The guard fixes the authorisation gap and the
      // 500 in one go.
      await this.assertConversationMember(conversationId, userId);
      await this.prisma.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId } },
          data: { isPinned }
      });
      return { success: true };
  }

  /**
   * Mark a conversation read up to now for THIS member.
   *
   * This used to be a no-op that still returned `{ success: true }`, so the
   * "Mark as Read" menu item popped a success toast and changed nothing. It now
   * moves the member's read marker, which is what both the unread badge and the
   * read receipts derive from.
   */
  async markConversationAsRead(conversationId: string, userId: string) {
      await this.assertConversationMember(conversationId, userId);
      await this.prisma.conversationMember.update({
          where: { conversationId_userId: { conversationId, userId } },
          data: { lastReadAt: new Date() },
      });
      return { success: true };
  }

  async setMessagePinned(messageId: string, userId: string, isPinned: boolean) {
      await this.assertMessageAccess(messageId, userId);
      await this.prisma.message.update({
          where: { id: messageId },
          data: { isPinned }
      });
      return { success: true };
  }

  async setMessageStarred(messageId: string, userId: string, starred: boolean) {
      await this.assertMessageAccess(messageId, userId);
      const msg = await this.prisma.message.findUnique({ where: { id: messageId }});
      if (!msg) throw new NotFoundException('Message not found');

      let starredBy = msg.starredBy || [];
      if (starred && !starredBy.includes(userId)) starredBy.push(userId);
      if (!starred) starredBy = starredBy.filter(id => id !== userId);

      await this.prisma.message.update({
          where: { id: messageId },
          data: { starredBy }
      });
      return { success: true };
  }

  async reactToMessage(messageId: string, userId: string, reaction: string) {
      await this.assertMessageAccess(messageId, userId);
      const msg = await this.prisma.message.findUnique({ where: { id: messageId }});
      if (!msg) throw new NotFoundException('Message not found');

      // reactions format: { [emoji]: [userIds] }
      const reactions: any = msg.reactions || {};
      
      if (!reactions[reaction]) reactions[reaction] = [];
      if (reactions[reaction].includes(userId)) {
          reactions[reaction] = reactions[reaction].filter((id: string) => id !== userId);
          if (reactions[reaction].length === 0) delete reactions[reaction];
      } else {
          reactions[reaction].push(userId);
      }

      await this.prisma.message.update({
          where: { id: messageId },
          data: { reactions }
      });
      return { success: true };
  }
}

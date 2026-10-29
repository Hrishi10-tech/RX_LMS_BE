import { Injectable, Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { CommunicationService } from '../communication.service';
import { PresenceService } from '../presence.service';
import { CommEvent } from '../events';

@Injectable()
export class MessagesHandler {
  private readonly logger = new Logger(MessagesHandler.name);

  constructor(
    private readonly commService: CommunicationService,
    private readonly prisma: PrismaService,
    private readonly presence: PresenceService,
  ) {}

  async handleSendMessage(
    server: Server,
    socket: Socket,
    payload: { conversationId: string; text: string; tempId: string },
  ): Promise<{ event: string; data: unknown } | void> {
    const senderId = this.presence.getUserIdFor(socket.id);
    if (!senderId) return;

    try {
      const message = await this.commService.createMessage(senderId, payload);
      const conv = await this.prisma.conversation.findUnique({
        where: { id: payload.conversationId },
        include: { members: true },
      });
      if (conv) {
        for (const member of conv.members) {
          const targetRoom = this.presence.userRoom(member.userId);
          if (targetRoom) {
            server.to(targetRoom).emit(CommEvent.MessageNew, { ...message, tempId: payload.tempId });
          }
        }
      }
      return { event: CommEvent.MessageEcho, data: message };
    } catch (e: any) {
      // Surface the real reason. This used to swallow everything into a flat
      // "Failed to send message", so a client could not tell "you're not a
      // member of this conversation" from "the text was empty" — both looked
      // like an unexplained failure. Service errors are HttpExceptions with a
      // user-safe message; anything else stays generic so we never leak
      // internals over the socket.
      const reason =
        typeof e?.getStatus === 'function' && typeof e?.message === 'string'
          ? e.message
          : 'Failed to send message';
      this.logger.warn(`sendMessage failed for socket ${socket.id}: ${e?.message || e}`);
      // Echo the tempId back. The client renders an optimistic bubble keyed on
      // it the instant you press send; without the id in this payload it had no
      // way to tell WHICH pending message died, so a rejected send sat on screen
      // looking delivered forever. socket.emit() never throws, so the client's
      // try/catch around it caught nothing — this event is the only signal.
      socket.emit(CommEvent.Error, { message: reason, tempId: payload?.tempId });
    }
  }
}

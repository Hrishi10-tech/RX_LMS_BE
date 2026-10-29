import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { CommEvent } from './events';
import { PresenceHandler } from './handlers/presence.handler';
import { MessagesHandler } from './handlers/messages.handler';
import { PresenceService } from './presence.service';

// CORS allow-list — comma-separated in CORS_ORIGINS env, defaults to dev frontend.
const allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

@WebSocketGateway({ cors: { origin: allowedOrigins, credentials: true } })
export class CommunicationGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly presenceHandler: PresenceHandler,
    private readonly messagesHandler: MessagesHandler,
    private readonly presence: PresenceService,
  ) {}

  handleConnection(socket: Socket) {
    return this.presenceHandler.onConnect(this.server, socket);
  }

  handleDisconnect(socket: Socket) {
    return this.presenceHandler.onDisconnect(this.server, socket);
  }

  @SubscribeMessage(CommEvent.SendMessage)
  onSendMessage(@ConnectedSocket() socket: Socket, @MessageBody() payload: any) {
    return this.messagesHandler.handleSendMessage(this.server, socket, payload);
  }

  notifyRemovedFromConversation(removedUserId: string, conversationId: string): void {
    const targetRoom = this.presence.userRoom(removedUserId);
    if (targetRoom) {
      this.server.to(targetRoom).emit('conversation:removed', { conversationId });
    }
  }

  /**
   * Push a domain event to a set of users' live sockets over RelayedEvent —
   * which the client fans out to every listener registered via the socket
   * context. Best-effort: a user with no active socket simply isn't reached
   * (they pick the change up on their next page load / refetch). Lets
   * non-communication modules nudge the UI in real time (e.g. an approved loan
   * extension tells the inventory Returns desk to refetch) without each owning
   * a socket server. userIds are de-duped so an overlapping recipient set never
   * double-emits. Errors are swallowed: a socket hiccup must never fail the
   * caller's already-committed business transaction.
   */
  emitToUsers(userIds: string[], payload: unknown): void {
    // Single multi-room broadcast rather than one emit per user. Socket.IO
    // (and the Redis adapter, on the scale profile) treats `to([rooms]).emit()`
    // as ONE publish that fans out to every matching room, and de-dupes a
    // socket that is in more than one targeted room — so a 200-recipient
    // fan-out costs one publish, not 200. Per-user rooms are unique, so there
    // is no double-delivery to worry about either way.
    const rooms = [...new Set(userIds)]
      .map((id) => this.presence.userRoom(id))
      .filter((r): r is string => !!r);
    if (rooms.length === 0) return;
    try {
      this.server.to(rooms).emit(CommEvent.RelayedEvent, payload);
    } catch {
      // best-effort fan-out — ignore a failed emit
    }
  }

  /**
   * Close every live socket a user holds. Called whenever their sessions are
   * cut off (deactivated, deleted, password changed). The HTTP side already
   * refuses their old token, but an open tab's socket stayed connected and
   * kept receiving live events until the person happened to click something.
   * Reconnecting fails the socket auth check, so they stay out.
   */
  disconnectUser(userId: string): void {
    try {
      this.server.in(this.presence.userRoom(userId)).disconnectSockets(true);
    } catch {
      // best-effort: the token check still stops them on their next request
    }
  }

  /**
   * Fan a newly-created message out to a conversation's members.
   *
   * The socket `sendMessage` path already does this; the HTTP endpoint (the
   * client's fallback when its socket is down) persisted the message but
   * emitted nothing, so recipients only saw it after a manual refresh. Same
   * event and shape as the socket path, so clients need no special-casing.
   */
  broadcastNewMessage(memberIds: string[], message: unknown): void {
    for (const userId of [...new Set(memberIds)]) {
      try {
        this.server.to(this.presence.userRoom(userId)).emit(CommEvent.MessageNew, message);
      } catch {
        // best-effort: a failed emit must not fail an already-saved message
      }
    }
  }

}

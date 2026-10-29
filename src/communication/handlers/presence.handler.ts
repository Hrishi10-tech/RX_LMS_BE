import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import { PrismaService } from '../../prisma/prisma.service';
import { PresenceService } from '../presence.service';
import { CommEvent } from '../events';
import { verifySocketAuth } from '../middleware/socket-auth.middleware';

@Injectable()
export class PresenceHandler {
  private readonly logger = new Logger(PresenceHandler.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly presence: PresenceService,
  ) {}

  async onConnect(server: Server, socket: Socket): Promise<void> {
    const auth = await verifySocketAuth(socket, this.jwtService, this.prisma);
    if (auth.ok === false) {
      this.logger.warn(`WS connect rejected: ${auth.reason} (socket=${socket.id})`);
      socket.emit(CommEvent.AuthError, { message: auth.reason });
      socket.disconnect(true);
      return;
    }

    // verifySocketAuth awaits the JWT check and a user lookup. If the client
    // went away meanwhile, its disconnect handler has already run and found
    // nothing to unregister — registering the dead socket id now would show
    // the user online until the server restarts.
    if (!socket.connected) return;

    const { userId } = auth;
    this.presence.registerUser(userId, socket.id);
    // Join the per-user room that every targeted emit addresses. With the Redis
    // adapter this is what lets another replica deliver to this socket; without
    // it, it behaves exactly like the old direct-to-socket emit.
    socket.join(PresenceService.userRoom(userId));

    try {
      await this.prisma.user.updateMany({ where: { id: userId }, data: { isOnline: true } });
    } catch {}

    socket.broadcast.emit(CommEvent.Presence, { userId, status: 'online' });
    this.logger.log(`Connected: ${userId} -> ${socket.id}`);
  }

  async onDisconnect(server: Server, socket: Socket): Promise<void> {
    const result = this.presence.unregisterSocket(socket.id);
    if (!result) return;
    const { userId, wasActive } = result;

    if (wasActive) {
      try {
        await this.prisma.user.updateMany({
          where: { id: userId },
          data: { isOnline: false, lastSeen: new Date() },
        });
      } catch {}
      socket.broadcast.emit(CommEvent.Presence, { userId, status: 'offline', lastSeen: new Date() });
    } else {
      this.logger.debug(`Socket ${socket.id} disconnected but user ${userId} still has another socket open — skipping cleanup`);
      // Another tab/device is still live, so the user is not offline. The
      // multi-socket guard stays now that calls are gone: without it, closing a
      // second tab would broadcast "offline" while the user is still connected
      // in the first one.
    }
  }
}

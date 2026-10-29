import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { CommunicationService } from './communication.service';
import { CommunicationGateway } from './gateway';
import { PresenceService } from './presence.service';
import { PresenceHandler } from './handlers/presence.handler';
import { MessagesHandler } from './handlers/messages.handler';
import { MessagesController } from './messages/messages.controller';

@Module({
  imports: [
    // Gateway needs JwtService to verify socket-connection tokens. Same secret as
    // the HTTP auth module — a valid access token authenticates the socket too.
    JwtModule.register({ secret: process.env.JWT_SECRET }),
  ],
  providers: [
    CommunicationService,
    PresenceService,

    PresenceHandler,
    MessagesHandler,

    CommunicationGateway,
  ],
  controllers: [MessagesController],
  // Exported so other feature modules (e.g. RequestsModule) can inject the
  // gateway to push live domain events to specific users' sockets. The gateway
  // holds the single Socket.IO server, so realtime fan-out lives here.
  exports: [CommunicationGateway],
})
export class CommunicationModule {}

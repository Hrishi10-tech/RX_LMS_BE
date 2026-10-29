import { Module } from '@nestjs/common';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { TakeoverController } from './takeover.controller';
import { TakeoverService } from './takeover.service';
import { ApprovalHistoryModule } from '../approval-history';
import { CommunicationModule } from '../communication/communication.module';
import { IndentsModule } from '../indents/indents.module';

@Module({
  imports: [ApprovalHistoryModule, CommunicationModule, IndentsModule],
  controllers: [UsersController, TakeoverController],
  providers: [UsersService, TakeoverService],
  exports: [UsersService],
})
export class UsersModule {}

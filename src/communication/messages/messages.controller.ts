import { Controller, Get, Post, Body, Param, Query, UseGuards, Patch, Delete } from '@nestjs/common';
import { CommunicationService } from '../communication.service';
import { CommunicationGateway } from '../gateway';
import { JwtAuthGuard } from '../../common/guards';
import { CurrentUser } from '../../common/decorators';
import { IsString, IsArray, IsOptional, IsEnum, IsUUID, ArrayMaxSize, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { ConversationType } from '@prisma/client';
import { SendMessageDto } from './dto/send-message.dto';
import { UpdateConversationDto, AddMemberDto, SetMemberRoleDto, SetPinnedDto, SetStarredDto, ReactToMessageDto } from './dto/conversation-actions.dto';

export class CreateConversationDto {
  @IsArray()
  @ArrayMaxSize(500, { message: 'A conversation cannot have more than 500 members.' })
  @IsUUID('4', { each: true })
  memberIds: string[];

  // The client speaks lowercase ('direct' / 'group'); the Prisma enum is
  // uppercase. Normalise before @IsEnum so either case is accepted.
  @Transform(({ value }) => (typeof value === 'string' ? value.toUpperCase() : value))
  @IsEnum(ConversationType)
  type: ConversationType;

  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;
}

@Controller('messaging')
@UseGuards(JwtAuthGuard)
export class MessagesController {
  constructor(
    private readonly commService: CommunicationService,
    private readonly gateway: CommunicationGateway,
  ) {}

  @Get('users')
  getUsers() {
    return this.commService.getUsers();
  }

  @Get('messages/starred')
  getStarredMessages(@CurrentUser() user: any) {
    return this.commService.getStarredMessages(user.id);
  }

  /**
   * Unread summary for the sidebar badge. Deliberately separate from
   * `conversations`: the badge is fetched on every page and after every
   * incoming message, and that endpoint returns the full conversation list.
   */
  @Get('messages/unread-count')
  unreadCount(@CurrentUser() user: any) {
    return this.commService.unreadMessageCount(user.id);
  }

  @Get('conversations')
  getConversations(@CurrentUser() user: any) {
    return this.commService.getConversations(user.id);
  }

  @Post('conversations')
  createConversation(@CurrentUser() user: any, @Body() body: CreateConversationDto) {
    return this.commService.createConversation(user.id, body.memberIds, body.type, body.name);
  }

  @Patch('conversations/:id')
  updateConversation(@CurrentUser() user: any, @Param('id') id: string, @Body() body: UpdateConversationDto) {
    return this.commService.updateConversation(id, user.id, body);
  }

  @Delete('conversations/:id')
  deleteConversation(@CurrentUser() user: any, @Param('id') id: string) {
    return this.commService.deleteConversation(id, user.id);
  }

  @Post('conversations/:id/members')
  addMember(@CurrentUser() user: any, @Param('id') id: string, @Body() body: AddMemberDto) {
    return this.commService.addMember(id, user.id, body.userId);
  }

  @Delete('conversations/:id/members/:userId')
  async removeMember(@CurrentUser() user: any, @Param('id') id: string, @Param('userId') targetUserId: string) {
    const result = await this.commService.removeMember(id, user.id, targetUserId);
    // Tell the removed user's client(s) to drop the conversation locally so
    // they don't keep showing cached history after being kicked.
    if (result?.removedUserId && result?.conversationId) {
      this.gateway.notifyRemovedFromConversation(result.removedUserId, result.conversationId);
    }
    return result;
  }

  @Patch('conversations/:id/members/:userId/role')
  setMemberRole(@CurrentUser() user: any, @Param('id') id: string, @Param('userId') targetUserId: string, @Body() body: SetMemberRoleDto) {
    return this.commService.setMemberRole(id, user.id, targetUserId, body.role);
  }

  @Patch('conversations/:id/pin')
  setConversationPinned(@CurrentUser() user: any, @Param('id') id: string, @Body() body: SetPinnedDto) {
    return this.commService.setConversationPinned(id, user.id, body.isPinned);
  }

  @Patch('conversations/:id/read')
  markConversationAsRead(@CurrentUser() user: any, @Param('id') id: string) {
    return this.commService.markConversationAsRead(id, user.id);
  }

  @Patch('messages/:id/pin')
  setMessagePinned(@CurrentUser() user: any, @Param('id') id: string, @Body() body: SetPinnedDto) {
    return this.commService.setMessagePinned(id, user.id, body.isPinned);
  }

  @Patch('messages/:id/star')
  setMessageStarred(@CurrentUser() user: any, @Param('id') id: string, @Body() body: SetStarredDto) {
    return this.commService.setMessageStarred(id, user.id, body.starred);
  }

  @Patch('messages/:id/react')
  reactToMessage(@CurrentUser() user: any, @Param('id') id: string, @Body() body: ReactToMessageDto) {
    return this.commService.reactToMessage(id, user.id, body.reaction);
  }

  @Get('conversations/:id/messages')
  getMessages(
    @CurrentUser() user: any,
    @Param('id') id: string,
    // Optional cursor: pass the oldest message id you already have to fetch
    // the page before it. Omitted → the most recent page.
    @Query('before') before?: string,
  ) {
    return this.commService.getMessages(id, user.id, before);
  }

  @Post('conversations/:id/messages')
  async sendMessage(@CurrentUser() user: any, @Param('id') id: string, @Body() body: SendMessageDto) {
    const message = await this.commService.createMessage(user.id, { conversationId: id, text: body.text });
    // Deliver live, exactly like the socket path — this endpoint is the
    // client's fallback when its socket is down, and previously the message
    // reached the database but never the recipients' screens.
    const memberIds = await this.commService.getConversationMemberIds(id);
    this.gateway.broadcastNewMessage(memberIds, message);
    return message;
  }
}

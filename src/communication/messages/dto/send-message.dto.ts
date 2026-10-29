import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

/**
 * Body for POST /messaging/conversations/:id/messages. The 10,000-char cap
 * mirrors CommunicationService.MESSAGE_TEXT_CAP — the service already enforces
 * it (and is the single source of truth for the Socket.IO path, which this DTO
 * doesn't cover), so this just rejects an oversized HTTP message earlier, at
 * the edge, before it reaches the service.
 */
export class SendMessageDto {
  // Order matters: with only MaxLength, an ABSENT `text` still ran the length
  // validator, so POSTing `{}` came back with the confusing
  // "Message exceeds 10,000 character limit." alongside the real errors.
  // IsString/IsNotEmpty report the actual problem first.
  @IsString({ message: 'Message text is required.' })
  @IsNotEmpty({ message: 'Message text cannot be empty.' })
  @MaxLength(10_000, { message: 'Message exceeds 10,000 character limit.' })
  text!: string;
}

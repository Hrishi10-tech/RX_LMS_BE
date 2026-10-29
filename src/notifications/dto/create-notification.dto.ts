import { IsEnum, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { NotificationType } from '@prisma/client';

/**
 * Strict input shape for the manual "send notification" endpoint. Every
 * field is bounded — without these caps the endpoint was a stored-XSS /
 * phishing vector (an attacker with INVENTORY role could craft long
 * messages, embed payloads, or spam any user ID).
 *
 * Note: `type` is whitelisted to the Prisma enum, and message/title
 * lengths are tight enough that the notification fits comfortably in any
 * UI surface without being weaponisable as a spam blast.
 */
export class CreateNotificationDto {
  @IsUUID()
  userId!: string;

  @IsEnum(NotificationType, { message: 'type must be a valid NotificationType' })
  type!: NotificationType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(120, { message: 'title is too long (max 120 chars)' })
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(1000, { message: 'message is too long (max 1000 chars)' })
  message!: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  relatedEntityId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  relatedEntityType?: string;
}

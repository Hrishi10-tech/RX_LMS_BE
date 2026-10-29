import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class CreateFeedbackDto {
  // Cap at ~4000 chars — generous for prose, prevents abuse. Tightened from
  // unbounded so a single rogue submission can't bloat the inbox.
  @IsString()
  @IsNotEmpty({ message: 'Feedback message is required.' })
  @MaxLength(4000, { message: 'Feedback is too long (max 4000 characters).' })
  message!: string;
}

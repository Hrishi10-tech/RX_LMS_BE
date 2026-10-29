import { IsBoolean, IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';

/**
 * Chat bodies that were inline TypeScript annotations on `@Body()` — erased at
 * runtime, so nothing validated them. `setConversationPinned` took
 * `{ isPinned: boolean }` and would accept a string, a number or nothing at
 * all and write whatever arrived.
 *
 * Faithful translations: same fields, same optionality. The pipe runs with
 * `forbidNonWhitelisted`, so no field is invented here.
 */
export class UpdateConversationDto {
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'A conversation name can be at most 200 characters.' })
  name?: string;

  // A URL or data reference chosen in the UI, not an upload.
  @IsOptional()
  @IsString()
  profilePicture?: string;
}

export class AddMemberDto {
  @IsString()
  @IsNotEmpty({ message: 'userId is required.' })
  userId!: string;
}

export class SetMemberRoleDto {
  // Left as a plain string: the service owns the list of legal roles and
  // answers with its own message, and duplicating that set here would be two
  // places to update when it changes.
  @IsString()
  @IsNotEmpty({ message: 'role is required.' })
  role!: string;
}

/** Shared by the conversation and message pin routes — same one-field shape. */
export class SetPinnedDto {
  @IsBoolean()
  isPinned!: boolean;
}

export class SetStarredDto {
  @IsBoolean()
  starred!: boolean;
}

export class ReactToMessageDto {
  @IsString()
  @MaxLength(32, { message: 'That is not a reaction.' })
  reaction!: string;
}

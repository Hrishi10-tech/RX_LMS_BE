import { IsArray, IsOptional, IsString, IsNotEmpty, ValidateNested, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';

/**
 * Body for `PATCH /indents/:id` — editing the lines of an existing indent.
 *
 * This was `@Body() body: any`, the last one in the app. The service had
 * already closed the dangerous half: its own comment records that the PATCH
 * path "applied each patch field straight to the DB", so every create-time
 * guard was bypassed on update, and `url: "javascript:alert(1)"`,
 * `qty: 200000` and `name: ""` were all confirmed accepted. Those rules now
 * live in `validateItemPatch`, mirroring CreateIndentItemDto.
 *
 * What was still missing is the shape: with `any` there is no metatype, so
 * ValidationPipe's `whitelist` never engages and any extra property reaches
 * the service untouched.
 *
 * Fields here are exactly the ones the service reads — taken from its
 * `patch.*` references, not from the Prisma model — because the pipe runs
 * with `forbidNonWhitelisted` and a field the UI sends that is missing here
 * would start returning 400 on a form that works today.
 */
class IndentItemPatchDto {
  @IsString()
  @IsNotEmpty({ message: 'Each edited line needs its id.' })
  id!: string;

  /**
   * `qty` and `unitAmount` are deliberately not type-checked here.
   *
   * `validateItemPatch` coerces them with `Number()` and enforces the real
   * rules — at least 1, at most 100,000 for quantity; non-negative and under
   * the unit cap for amount — naming the line in the message. The UI sends
   * numbers, but the service also keeps a legacy path for callers that may
   * not, and a DTO that rejects what the service accepts is a regression
   * dressed up as a tightening.
   */
  @IsOptional() qty?: number | string;
  @IsOptional() unitAmount?: number | string;

  @IsOptional() @IsString() @MaxLength(255) name?: string;
  @IsOptional() @IsString() @MaxLength(2000) url?: string;
  @IsOptional() @IsString() @MaxLength(2000) purpose?: string;
  @IsOptional() @IsString() @MaxLength(50) unit?: string;
  @IsOptional() @IsString() @MaxLength(10) currency?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsString() @MaxLength(255) partNumber?: string;
}

export class UpdateIndentDto {
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => IndentItemPatchDto)
  items?: IndentItemPatchDto[];

  /**
   * The version this edit started from. The service answers 409 if somebody
   * else saved in the meantime, rather than letting this write silently
   * overwrite theirs — so it is optional in shape but load-bearing in effect.
   */
  @IsOptional()
  @IsString()
  expectedUpdatedAt?: string;

  /** Legacy single-line edit: no item id, updates the first line. */
  @IsOptional()
  qty?: number | string;
}

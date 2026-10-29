import { IsBoolean, IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';
import { Transform } from 'class-transformer';

/**
 * Bodies for the project routes.
 *
 * These were inline TypeScript annotations on `@Body()`, which are erased at
 * runtime — so ValidationPipe had no class to check and `create` would happily
 * take `{}` and write a project with `name: undefined`.
 *
 * The shapes are a faithful translation of those annotations: same fields,
 * same optionality. Nothing is tightened beyond "it must be the type it always
 * said it was", because the pipe runs with `forbidNonWhitelisted` and a field
 * invented here would start rejecting requests that work today.
 */
export class CreateProjectDto {
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsNotEmpty({ message: 'A project needs a name.' })
  @MaxLength(200, { message: 'A project name can be at most 200 characters.' })
  name!: string;
}

export class UpdateProjectDto {
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsNotEmpty({ message: 'A project name cannot be blank.' })
  @MaxLength(200, { message: 'A project name can be at most 200 characters.' })
  name?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

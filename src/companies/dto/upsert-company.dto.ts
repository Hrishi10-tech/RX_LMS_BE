import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateCompanyDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  name!: string;

  // Optional short code (e.g. GST, internal abbreviation). Unique when set.
  @IsOptional()
  @IsString()
  @MaxLength(32)
  code?: string;

  // True (default) = our own company; false = sister / partner entity we
  // share assets with. Drives the "ours vs partner" split on the dashboard.
  @IsOptional()
  @IsBoolean()
  isOwn?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class UpdateCompanyDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  code?: string;

  @IsOptional()
  @IsBoolean()
  isOwn?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}
